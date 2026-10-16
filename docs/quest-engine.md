# Quest engine

The base game is conquering and holding territory. Quests sit on top of it: time-limited
challenges built from a fixed vocabulary of **attributes** the engine understands, so a new quest is
a piece of data an organiser fills in, not new code. Completing quests earns **points** for the
player and their team.

Code: [`quest-engine.js`](../quest-engine.js) (`QuestRules`, `QUEST_METRICS`, `QUEST_GOALS`).
Tests: "Quest A" to "Quest I" in [`tests.html`](../tests.html).

## Anatomy of a quest

| Part | Says | Values |
|---|---|---|
| `metric` | What is measured (the quest attribute) | see [Metrics](#metrics) |
| `participants` | Who competes | `players` or `teams` |
| `goal` | What winning or completing means | `leaderboard`, `target`, `race` (+ `target`, `clock`) |
| `rules` | What counts for this quest | modes, speed, minimum activity, marker order |
| `map` | Things placed on the map | `flags`, `markers`, `area` |
| `rewards` | Points awarded | `places`, `completion`, `split` |
| `startsAt`, `endsAt` | The quest window | timestamps |

Only activities and records **inside the window** count. The base game's rules (loops, perimeter,
speed, 8 hours) always apply first; quest rules can only narrow what counts, never loosen the game.

## Metrics

| `metric` | Measures | Unit | Comes from |
|---|---|---|---|
| `distance` | Distance of valid activities | km | activity records |
| `activities` | Number of valid activities | count | activity records |
| `areaGained` | Land won minus land lost during the quest | km² | ledger |
| `areaHeld` | Land held right now (optionally only inside the quest area) | km² | territories |
| `flagCaptures` | Times a flag was taken from someone else | count | flag capture events |
| `flagHold` | Minutes the flags were held | min | flag capture events |
| `markers` | GPS markers reached (passing within their radius) | count | marker events |

With `participants: 'teams'`, a team's value is the sum of its members' contributions, and land
counts for the team it was won for (as in the base game). Players without a team can't enter team
quests.

**Time to complete** isn't a separate metric: any `target` or `race` goal records when each
participant reached the target, and `timeMs` is how long that took.

Adding an attribute means adding one entry to `QUEST_METRICS`: a label, a unit, a description (for
the admin page) and a function turning records into contributions
`{ playerId, teamId, value, at }`.

## Goals

| `goal.kind` | Meaning | Ranking | Place points |
|---|---|---|---|
| `leaderboard` | Highest total when the quest ends wins | by value | when the quest ends |
| `target` | Everyone who reaches `target` completes | completed first, by when | (completion points only) |
| `race` | First to reach `target` wins | completed first, by time taken | as each finishes (order can't change) |

- `target`: a number in the metric's unit, or `'all'` for markers (all of them).
- `clock`: `'quest'` (time from the quest start) or `'personal'` (from the participant's first
  contribution: a time trial, so starting late doesn't matter).

## Quest-specific rules

| `rules.` | Default | Effect |
|---|---|---|
| `modes` | `['gps', 'gpx']` | Activity types that count (`'click'` = test mode) |
| `maxSpeedMph` | none | Activities faster than this don't count (stricter than the game's 15 mph if set lower) |
| `minActivityKm` | none | Activities shorter than this don't count |
| `markerOrder` | `'any'` | `'sequential'`: markers only count in order (a course) |
| `map.area` | none | For `areaHeld`: only land inside this polygon counts |

## Rewards and points

```js
rewards: { places: [100, 60, 30], completion: 25, split: 'contribution' }
```

- **Places:** points for 1st, 2nd, 3rd… (leaderboards and races).
- **Completion:** points for reaching the target (`target` and `race` goals).
- **Who gets them:**
  - **Player quest:** the player gets the points, and they also count for **the team the player was
    on when they earned them** (the base game's "land belongs to the team first").
  - **Team quest:** the team gets the points, shared among the members who contributed, in
    proportion to their contribution (`split: 'contribution'`) or equally (`split: 'equal'`).
- Team totals are always the sum of members' points, so nothing is counted twice.

## Examples

```js
// Most distance by a single player this week
{ metric: 'distance', participants: 'players',
  goal: { kind: 'leaderboard' }, rewards: { places: [100, 60, 30] } }

// Team challenge: walk 50 km together this month (every team that does it gets 40 points)
{ metric: 'distance', participants: 'teams',
  goal: { kind: 'target', target: 50 }, rewards: { completion: 40 } }

// Biggest land grab of the weekend (GPS only, no uploads)
{ metric: 'areaGained', participants: 'teams', goal: { kind: 'leaderboard' },
  rules: { modes: ['gps'] } }

// Hold the most of the park when the quest ends
{ metric: 'areaHeld', participants: 'teams', goal: { kind: 'leaderboard' },
  map: { area: <park polygon> } }

// Capture the flag: first team to take flags 3 times
{ metric: 'flagCaptures', participants: 'teams', goal: { kind: 'race', target: 3 },
  map: { flags: [...] }, rewards: { places: [150, 75] } }

// King of the hill: longest total hold
{ metric: 'flagHold', participants: 'teams', goal: { kind: 'leaderboard' }, map: { flags: [...] } }

// Checkpoint course: visit 5 markers in order, fastest time wins (time trial)
{ metric: 'markers', participants: 'players',
  goal: { kind: 'race', target: 'all', clock: 'personal' },
  rules: { markerOrder: 'sequential' },
  map: { markers: [{ lat, lng, radiusM: 30, name: 'Bandstand' }, ...] },
  rewards: { places: [100, 60, 30], completion: 20 } }
```

The five original quest types still work: `QuestRules.normalize()` translates them
(e.g. `team_territory` → `areaGained` for teams), and a test checks the results are unchanged.

## How it fits together (next steps)

The engine is pure: records in, standings and awards out. Wiring it in:

1. **Markers (server).** When processing an activity, the server runs `QuestRules.markerHits()`
   for each live quest with markers and stores the hits as `questEvents` (`kind: 'marker'`). Any
   valid activity counts, whether or not it claimed land.
2. **Points (server).** A scheduled function evaluates live quests every few minutes and when they
   end, writes new awards to a `points` collection (`{ questId, playerId, teamId, points, reason }`,
   one per award, never duplicated), and keeps running totals on players and teams. When a quest
   ends, its final standings are frozen on the quest (needed for `areaHeld`, which is a
   point-in-time value).
3. **App.** Quest cards show progress bars, completion times and points; the stats banner and ranks
   gain quest points for players and teams.
4. **Admin page (feature/admin-quests).** Forms built from `QUEST_METRICS`, `QUEST_GOALS` and the
   rules table: pick a metric, participants and goal, then only the relevant settings appear, plus
   map tools for flags, markers and areas.

## Open questions

- Should quest points and territory be **one score** (e.g. 1 point per 0.01 km²) or two separate
  rankings? (Currently separate.)
- Should points from a team quest go to members who joined the team **after** contributing, or
  stay with the team they contributed to? (Currently: shared by the team they were on when they
  contributed.)
- Can a player be in more than one quest at once? (Yes: quests only read records, so one activity
  can count for several quests.)
- Do quests ever **cost** something (entry, or points lost for failing)? (Currently no.)
