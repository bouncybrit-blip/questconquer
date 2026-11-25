/**
 * Steps quests: a quest made of steps, the engine under spy hunts, story quests and relays.
 *
 * A steps quest is an ordinary quest with the metric 'steps' (entries, standings, completions,
 * outcomes and patches all work as for any quest); its goal is every step completed. Each step:
 *   id, title       shown to everyone taking part
 *   needs           ids of the steps that must be complete before it opens (none: opens at the start).
 *                   Several open at once, and a step can wait for several (branching)
 *   kind            'answer'   completed by typing in an answer, which the server checks
 *                   'activity' completed by an activity goal (any quest metric: markers, flags,
 *                              distance...), counting only from when the step opened
 *   by              'assignee' only the player who took the step (or was given it by the captain)
 *                              does it; in a player's quest, the player
 *                   'team'     any teammate who entered (a spy's tags: anyone can find them)
 *
 * Secrets (questSecrets/{questId}, server only): each step's answer, its activity (whose map can hold
 * places nobody should see yet), and what it reveals when it opens and when it's completed:
 *   { steps: { [id]: { answer, activity: { metric, goal, rules, map }, onOpen: { text, markers },
 *     onComplete: { text, markers } } } }
 * Players only ever see a step's reveals, copied into their own progress when they happen.
 *
 * Progress (questSteps/{questId_key}, readable by that player or team only), one per participant:
 *   { questId, key, teamId, playerId, steps: { [id]: { openedAt, assignee, assignedAt, assignedBy,
 *     released: { from, by, at }, checkedInAt, checkedInBy, completedAt, completedBy } },
 *     revealed: { [id]: { open, early, done } }, wrong: { [id]: [times] } }
 * A completed step stays completed, whatever happens later.
 *
 * Alerts (StepRules.news): what changed in a player's or team's progress, for the app to tell them,
 * live (comparing two copies of the progress) or since their last visit (from the times stored).
 */

import { QuestRules, registerMetrics } from './quest-rules.js';

const STEP_KINDS = ['answer', 'activity'];
const STEP_BY = ['assignee', 'team'];
const MAX_STEPS = 60;
const MAX_TEXT = 2000;
// Wrong answers (and check-ins away from the place): at most this many per step in the window, then wait.
// For check-ins it also stops anyone finding a hidden place by trying position after position
const WRONG_ANSWERS = { count: 10, windowMs: 10 * 60e3 };
// A check-in counts this far beyond a marker's radius (a phone's reading is rarely exact)
const CHECK_IN_ALLOWANCE_M = 20;
const METRES_PER_DEGREE = 111195;

const distanceM = (a, b) => {
  const cos = Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
  return Math.hypot((a.lng - b.lng) * cos, a.lat - b.lat) * METRES_PER_DEGREE;
};

// The id of the quest an activity step runs as (its events are recorded under it)
const subQuestId = (questId, stepId) => `${questId}~${stepId}`;

// Answers match ignoring case, accents, spaces and punctuation
function normaliseAnswer(text) {
  return String(text ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

const cleanReveal = (reveal) => {
  if (!reveal) return null;
  const out = {};
  if (reveal.text) out.text = String(reveal.text).slice(0, MAX_TEXT);
  if (Array.isArray(reveal.markers) && reveal.markers.length) {
    out.markers = reveal.markers.map(m => ({ lat: Number(m.lat), lng: Number(m.lng), radiusM: Number(m.radiusM) || 30 }));
  }
  return Object.keys(out).length ? out : null;
};

class StepRules {
  /**
   * What's wrong with a set of steps and their secrets, in words for the organiser
   * @param {Object} quest - the steps quest (for the activity steps' dates and participants)
   * @param {Array} steps - [{ id, title, needs, kind, by }]
   * @param {Object} secrets - { [id]: { answer, activity, onOpen, onComplete } }
   * @returns {Array} problems
   */
  static validate(quest, steps, secrets = {}) {
    const problems = [];
    if (!Array.isArray(steps) || !steps.length) return ['Add at least one step'];
    if (steps.length > MAX_STEPS) problems.push(`Up to ${MAX_STEPS} steps`);
    const ids = new Set();
    for (const step of steps) {
      const name = step && step.title ? `"${step.title}"` : 'A step';
      if (!step || typeof step.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(step.id)) { problems.push(`${name} needs an id of letters, numbers, - or _`); continue; }
      if (ids.has(step.id)) problems.push(`Two steps share the id ${step.id}`);
      ids.add(step.id);
      if (!step.title || !String(step.title).trim()) problems.push(`Step ${step.id} needs a title`);
      if (!STEP_KINDS.includes(step.kind)) problems.push(`Step ${step.id}: choose how it's completed (an answer or an activity)`);
      if (step.by && !STEP_BY.includes(step.by)) problems.push(`Step ${step.id}: who does it is the one who takes it, or the whole team`);
      const secret = secrets[step.id] || {};
      if (step.kind === 'answer' && !normaliseAnswer(secret.answer)) problems.push(`Step ${step.id} needs an answer`);
      if (step.kind === 'activity') {
        if (!secret.activity) problems.push(`Step ${step.id} needs an activity goal`);
        else if (secret.activity.metric === 'steps') problems.push(`Step ${step.id}: a step can't be a steps quest`);
        else {
          const sub = this.subQuest(quest, step, secret);
          for (const problem of QuestRules.validate({ ...sub, title: step.title || 'Step' })) problems.push(`Step ${step.id}: ${problem}`);
        }
      }
    }
    for (const step of steps) {
      for (const need of (step && step.needs) || []) if (!ids.has(need)) problems.push(`Step ${step.id} waits for a step that isn't there (${need})`);
    }
    if (!problems.length && this.hasCycle(steps)) problems.push('The steps wait for each other in a circle, so some would never open');
    return problems;
  }

  static hasCycle(steps) {
    const needs = new Map(steps.map(s => [s.id, s.needs || []]));
    const state = new Map();   // 1 visiting, 2 done
    const visit = (id) => {
      if (state.get(id) === 1) return true;
      if (state.get(id) === 2) return false;
      state.set(id, 1);
      const found = (needs.get(id) || []).some(visit);
      state.set(id, 2);
      return found;
    };
    return steps.some(s => visit(s.id));
  }

  // The steps as everyone taking part sees them: no answers, goals or reveals
  static outline(steps) {
    return steps.map(s => ({ id: s.id, title: String(s.title).trim().slice(0, 120), needs: [...(s.needs || [])], kind: s.kind, by: s.by || 'assignee' }));
  }

  // The secrets kept on the server, tidied
  static secretsOf(steps, secrets = {}) {
    return Object.fromEntries(steps.map((s) => {
      const secret = secrets[s.id] || {};
      return [s.id, {
        ...(s.kind === 'answer' ? { answer: normaliseAnswer(secret.answer) } : {}),
        ...(s.kind === 'activity' ? { activity: secret.activity } : {}),
        onOpen: cleanReveal(secret.onOpen),
        onComplete: cleanReveal(secret.onComplete)
      }];
    }));
  }

  /**
   * The quest an activity step runs as: its own goal and map, the steps quest's dates and
   * participants, entry required (the engine supplies each participant's entry from when the step
   * opened, for whoever does it)
   */
  static subQuest(quest, step, secret) {
    const activity = secret.activity || {};
    return {
      ...activity,
      id: subQuestId(quest.id, step.id),
      title: step.title,
      stepOf: { questId: quest.id, stepId: step.id },
      participants: quest.participants,
      startsAt: quest.startsAt,
      endsAt: quest.endsAt,
      ...(quest.teamId ? { teamId: quest.teamId } : {}),
      entry: { required: true },
      rewards: { places: [], completion: 0 }
    };
  }

  static emptyProgress(quest, key) {
    return {
      questId: quest.id, key,
      teamId: QuestRules.teamFromKey(key), playerId: QuestRules.playerFromKey(key),
      steps: {}, revealed: {}, wrong: {}
    };
  }

  /**
   * Open every step whose needs are all complete (only once the quest has started), copying in what
   * it reveals. A step with no needs opens at the start; one that waits opens when the last of its
   * needs was completed.
   * @returns {Array} ids of the steps opened
   */
  static advance(quest, secrets, progress, now) {
    if (now < quest.startsAt) return [];
    const opened = [];
    let more = true;
    while (more) {
      more = false;
      for (const step of quest.steps || []) {
        const mine = progress.steps[step.id] || {};
        if (mine.openedAt != null) continue;
        const needs = (step.needs || []).map(id => progress.steps[id] || {});
        if (needs.some(n => n.completedAt == null)) continue;
        const openedAt = needs.length ? Math.max(...needs.map(n => n.completedAt)) : quest.startsAt;
        progress.steps[step.id] = { ...mine, openedAt, assignee: mine.assignee || null };
        const reveal = (secrets[step.id] || {}).onOpen;
        const { early, ...before } = progress.revealed[step.id] || {};
        progress.revealed[step.id] = { ...before, open: reveal || null };
        opened.push(step.id);
        more = true;
      }
    }
    return opened;
  }

  /**
   * Complete a step (once: a completed step stays completed), reveal what it reveals and open what
   * waited for it
   * @returns {Array|null} steps opened by it, or null if it was already complete
   */
  static complete(quest, secrets, progress, stepId, at, by) {
    const mine = progress.steps[stepId];
    if (!mine || mine.openedAt == null || mine.completedAt != null) return null;
    progress.steps[stepId] = { ...mine, completedAt: Math.max(at, mine.openedAt), completedBy: by || null };
    progress.revealed[stepId] = { ...(progress.revealed[stepId] || {}), done: (secrets[stepId] || {}).onComplete || null };
    return this.advance(quest, secrets, progress, at);
  }

  // A step can be worked on: open and not complete
  static isOpen(progress, stepId) {
    const mine = progress.steps[stepId];
    return Boolean(mine && mine.openedAt != null && mine.completedAt == null);
  }

  /**
   * A step can be checked in at: open, or shown early by a check-in at the step before (so a team
   * out on one activity can go marker to marker before their route is saved)
   */
  static canCheckIn(progress, stepId) {
    const mine = progress.steps[stepId] || {};
    return this.isOpen(progress, stepId) || Boolean(mine.completedAt == null && ((progress.revealed || {})[stepId] || {}).early);
  }

  /**
   * Who does a step: in a player's quest the player; a 'team' step anyone who entered; otherwise
   * whoever took it (nobody until someone does)
   * @returns {string|null|'*'} a player id, null (nobody yet), or '*' (anyone who entered)
   */
  static doerOf(quest, step, progress) {
    if (quest.participants !== 'teams') return progress.playerId;
    if ((step.by || 'assignee') === 'team') return '*';
    return (progress.steps[step.id] || {}).assignee || null;
  }

  /**
   * Entries for an activity step's quest: those who do it, counting from when the step opened
   * (and, for the one who took it, from when they took it)
   */
  static stepEntries(quest, step, progress, entries) {
    const mine = progress.steps[step.id] || {};
    const doer = this.doerOf(quest, step, progress);
    if (!doer || mine.openedAt == null) return [];
    const from = Math.max(mine.openedAt, doer === '*' ? 0 : (mine.assignedAt || 0));
    const team = quest.participants === 'teams' ? progress.teamId : undefined;
    return entries
      .filter(e => e.questId === quest.id && (doer === '*' || e.userId === doer))
      .map((e) => {
        // The entry's spells for this participant, starting no earlier than the step
        const spells = QuestRules.entrySpells(e)
          .filter(s => team === undefined || (s.teamId || null) === team)
          .map(s => ({ ...s, from: Math.max(s.from, from) })).filter(s => s.to > s.from);
        if (!spells.length) return null;
        const last = spells[spells.length - 1];
        return { ...e, questId: subQuestId(quest.id, step.id), status: 'active', enteredAt: last.from, teamId: last.teamId,
          earlier: spells.slice(0, -1), ...(last.to !== Infinity ? { status: 'withdrawn', withdrawnAt: last.to } : {}) };
      })
      .filter(Boolean);
  }

  /**
   * A check-in at an activity step's place (the player's phone says where they are): if they're
   * there, what the steps waiting only for it reveal is shown at once, so a spy hunt's next marker
   * appears while they're still out. The step itself is completed only by the recorded route (the
   * 5-minute evaluation), so a faked position only shows the next marker early. Check-ins away from
   * the place count as wrong tries, so a hidden place can't be found by trying everywhere.
   * @returns {Object} { here, revealed: [step ids], wait }
   */
  static checkIn(quest, secrets, progress, stepId, position, now, by = null) {
    const recent = ((progress.wrong || {})[stepId] || []).filter(t => now - t < WRONG_ANSWERS.windowMs);
    if (recent.length >= WRONG_ANSWERS.count) return { here: false, revealed: [], wait: WRONG_ANSWERS.windowMs - (now - Math.min(...recent)) };
    const markers = ((((secrets[stepId] || {}).activity || {}).map || {}).markers) || [];
    const here = markers.some(m => distanceM(m, position) <= (m.radiusM || 30) + CHECK_IN_ALLOWANCE_M);
    if (!here) {
      progress.wrong = { ...(progress.wrong || {}), [stepId]: [...recent, now] };
      return { here: false, revealed: [], wait: 0 };
    }
    progress.steps[stepId] = { ...(progress.steps[stepId] || {}), checkedInAt: now, checkedInBy: by };
    // Steps that wait for this one and nothing else still open: reveal them early
    const revealed = [];
    for (const next of (quest.steps || []).filter(s => (s.needs || []).includes(stepId))) {
      const others = (next.needs || []).filter(id => id !== stepId);
      if (others.some(id => (progress.steps[id] || {}).completedAt == null)) continue;
      // (the step before may itself be shown early: its check-in counts the same)
      if ((progress.revealed[next.id] || {}).open || (progress.steps[next.id] || {}).openedAt != null) continue;
      const reveal = (secrets[next.id] || {}).onOpen;
      if (!reveal) continue;
      progress.revealed[next.id] = { ...(progress.revealed[next.id] || {}), open: reveal, early: true };
      revealed.push(next.id);
    }
    return { here: true, revealed, wait: 0 };
  }

  /**
   * Check an answer. Wrong answers are limited (WRONG_ANSWERS); the answer itself is never stored.
   * @returns {Object} { correct, wait } wait: ms until another try is allowed, when limited
   */
  static checkAnswer(secrets, progress, stepId, answer, now) {
    const recent = ((progress.wrong || {})[stepId] || []).filter(t => now - t < WRONG_ANSWERS.windowMs);
    if (recent.length >= WRONG_ANSWERS.count) return { correct: false, wait: WRONG_ANSWERS.windowMs - (now - Math.min(...recent)) };
    const correct = normaliseAnswer(answer) !== '' && normaliseAnswer(answer) === (secrets[stepId] || {}).answer;
    if (!correct) progress.wrong = { ...(progress.wrong || {}), [stepId]: [...recent, now] };
    return { correct, wait: 0 };
  }

  /**
   * What changed in a player's or team's progress, for alerts. Either live, comparing the progress
   * before and after (options.before), or since a time (options.since), from the times stored.
   * What the player did themselves isn't news (they saw it happen), except a step completed by
   * their activity, which the 5-minute check confirms later. A step given or taken back is news only
   * to the player it was given to or taken from (the quest card shows who has what).
   * @param {Object} quest - the quest, with its steps (titles and what each waits for)
   * @param {Object} progress - the progress now
   * @param {Object} options - { before } or { since }, and { userId } the player being told
   * @returns {Array} [{ kind: 'opened'|'shown'|'completed'|'assigned'|'released', stepId, title,
   *   by, to, at }] in the order they happened
   */
  static news(quest, progress, { before = null, since = null, userId = null } = {}) {
    const out = [];
    const was = id => ((before || {}).steps || {})[id] || {};
    const wasShown = id => Boolean((((before || {}).revealed || {})[id] || {}).early);
    const after = (t, then) => t != null && (before ? then == null : since != null && t > since);
    for (const step of quest.steps || []) {
      const now = (progress.steps || {})[step.id] || {};
      const old = was(step.id);
      const item = (kind, at, extra = {}) => out.push({ kind, stepId: step.id, title: step.title || step.id, at, ...extra });
      const shownEarly = Boolean(((progress.revealed || {})[step.id] || {}).early);
      // Shown early by a check-in at the step it waits for
      const checkIn = (step.needs || []).map(id => (progress.steps || {})[id] || {}).find(n => n.checkedInAt != null) || {};
      if (shownEarly && (before ? !wasShown(step.id) : since != null && checkIn.checkedInAt > since)) {
        item('shown', checkIn.checkedInAt || null, { by: checkIn.checkedInBy || null });
      }
      // Opened (not news if it was already shown early: the player knows where it is)
      if (after(now.openedAt, old.openedAt) && !(before ? wasShown(step.id) : false)) item('opened', now.openedAt);
      if (after(now.completedAt, old.completedAt)) item('completed', now.completedAt, { by: now.completedBy || null });
      if (now.assignee && now.assignedAt != null && (before ? now.assignee !== old.assignee : since != null && now.assignedAt > since)) {
        item('assigned', now.assignedAt, { to: now.assignee, by: now.assignedBy || null });
      }
      const released = now.released || {};
      if (released.at != null && !now.assignee && (before ? (old.released || {}).at !== released.at : since != null && released.at > since)) {
        item('released', released.at, { to: released.from || null, by: released.by || null });
      }
    }
    const mine = n => n.by != null && n.by === userId;
    const answered = n => ((quest.steps || []).find(s => s.id === n.stepId) || {}).kind === 'answer';
    return out
      .filter(n => !['assigned', 'released'].includes(n.kind) || n.to === userId)
      .filter(n => !(mine(n) && (n.kind !== 'completed' || answered(n))))
      .sort((a, b) => (a.at || 0) - (b.at || 0));
  }
}

/**
 * A spy hunt (version 1, GPS): markers in a chain, each shown only once the one before it is
 * reached (a check-in shows it at once; the recorded route completes the step). Any teammate who
 * entered can reach each one.
 * @param {Array} markers - [{ lat, lng, radiusM, name, clue }] in order
 * @param {Object} options - { modes } the activities that count (default live GPS and uploads)
 * @returns {Object} { steps, secrets } for steps.define
 */
function spyHuntSteps(markers, { modes = ['gps', 'gpx'] } = {}) {
  const steps = [];
  const secrets = {};
  markers.forEach((m, i) => {
    const id = `m${i + 1}`;
    const marker = { lat: Number(m.lat), lng: Number(m.lng), radiusM: Number(m.radiusM) || 30 };
    steps.push({ id, title: m.name ? String(m.name) : `Marker ${i + 1}`, kind: 'activity', by: 'team', needs: i ? [`m${i}`] : [] });
    secrets[id] = {
      activity: { metric: 'markers', goal: { kind: 'target', target: 'all' }, map: { markers: [marker] }, rules: { modes } },
      onOpen: { markers: [marker], ...(m.clue ? { text: String(m.clue) } : {}) }
    };
  });
  return { steps, secrets };
}

// The markers of a spy hunt, back from its steps and secrets (for the organiser's builder)
function spyHuntMarkers(steps = [], secrets = {}) {
  return steps.map((s) => {
    const secret = secrets[s.id] || {};
    const marker = (((secret.activity || {}).map || {}).markers || [])[0];
    if (!marker) return null;
    const clue = (secret.onOpen || {}).text;
    return { ...marker, name: /^Marker \d+$/.test(s.title) ? '' : s.title, ...(clue ? { clue } : {}) };
  }).filter(Boolean);
}

// The steps quest's own metric: steps completed (each counts for whoever completed it, for the team
// it was done for). The goal "all" means every step.
registerMetrics({
  steps: {
    label: 'Steps completed',
    integer: true, uses: 'steps', mapElements: [],
    unit: 'steps', unitOne: 'step',
    description: 'Steps of the quest completed: answers solved and activity goals reached, each opening the next',
    contributions: (quest, records) => (records.questSteps || [])
      .filter(p => p.questId === quest.id)
      .flatMap(p => Object.values(p.steps || {})
        .filter(s => s.completedAt != null)
        .map(s => ({ playerId: s.completedBy || p.playerId, teamId: p.teamId || null, value: 1, at: s.completedAt })))
  }
});

export { StepRules, normaliseAnswer, subQuestId, spyHuntSteps, spyHuntMarkers, STEP_KINDS, STEP_BY, WRONG_ANSWERS, CHECK_IN_ALLOWANCE_M };
