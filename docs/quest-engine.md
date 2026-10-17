# Quest engine

The base game is conquering and holding territory. Quests sit on top of it: time-limited
challenges built from a fixed vocabulary of **attributes** the engine understands, so a new quest is
a piece of data an organiser fills in, not new code. Completing quests earns **points** for the
player and their team.

Code: [`packages/quest-engine`](../packages/quest-engine) (`QuestRules`, `QUEST_METRICS`, `QUEST_GOALS`;
client and server APIs in `src/client.js` and `src/server.js`). The engine is generic: Territory
Conquest's land and flag metrics are a plugin (`packages/territory/src/quest-plugin.js`) registered
with `registerMetrics()`. See [architecture](architecture.md).
Tests: "Quest A" to "Quest Q" in [`tests/rules.test.js`](../tests/rules.test.js), and the quest
service in [`tests/server.test.js`](../tests/server.test.js).

## Anatomy of a quest

| Part | Says | Values |
|---|---|---|
| `metric` | What is measured (the quest attribute) | see [Metrics](#metrics) |
| `participants` | Who competes | `players` or `teams` |
| `goal` | What winning or completing means | `leaderboard`, `target`, `race` (+ `target`, `clock`) |
| `rules` | What counts for this quest | modes, speed, minimum activity, marker order |
| `map` | Things placed on the map | `flags`, `markers`, `area` |
| `rewards` | Points awarded | `places`, `completion`, `split` |
| `entry` | Who takes part | `required`, `fee` |
| `startsAt`, `endsAt` | The quest window | timestamps |
| `units` | How distances, areas and speeds are shown | `km` (default) or `mi` |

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

Adding an attribute means adding a metric: a label, a unit, a description (for the admin page)
and a function turning records into contributions `{ playerId, teamId, value, at }`. Generic ones
go in `QUEST_METRICS` (distance, activities, markers); game-specific ones are registered by the
game with `registerMetrics()` (here: area gained and held, flag captures and hold time, from the
territory package's quest plugin), along with any records they read (`sources` on the server).

## Goals

| `goal.kind` | Meaning | Ranking | Place points |
|---|---|---|---|
| `leaderboard` | Highest total when the quest ends wins | by value | when the quest ends |
| `target` | Everyone who reaches `target` completes | completed first, by when | (completion points only) |
| `race` | First to reach `target` wins | completed first, by time taken | as each finishes (order can't change) |

- `target`: a number in the metric's unit, or `'all'` for markers (all of them).
- `clock`: `'quest'` (time from the quest start) or `'personal'` (from the participant's first
  contribution: a time trial, so starting late doesn't matter).

## Units

Each quest is shown in **kilometres** (km, km², km/h) or **miles** (mi, mi², mph), never a mix, on
the quest builder and on players' quest cards. Stored values don't change with the units: distances
in km, areas in km², speeds in mph (the game's own limit is in mph), so the server and existing
quests are unaffected. `QuestRules.toUnits` / `fromUnits` convert, and `formatValue`,
`progressText`, `describeGoal` and `ruleChips` all use the quest's units.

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

## Entry (and fees, switched off for now)

```js
entry: { required: true, fee: { amount: 5, currency: 'USD' } }
```

- `required: false` (default): anyone whose activities qualify takes part automatically.
- `required: true`: players **enter** the quest (an `entries` record:
  `{ questId, userId, teamId, enteredAt, status, payment }`). Only entrants count, and only from
  the moment they entered. A team takes part through the members who entered. Entrants who haven't
  done anything yet still appear in the standings, so they can fail.
- **Fees** are stored with the quest but only apply when **payments are switched on**
  (`options.paymentsEnabled`; a game setting, off during development and testing). While off,
  every entry is free; when on, entries count only once `payment.status` is `'paid'`.

When payments are built (later, not now):

- **Website:** a payment provider such as Stripe Checkout; a server function marks the entry paid
  when the provider confirms.
- **iPhone and Android apps:** Apple and Google generally require their own in-app purchase systems
  (and take a commission) for paid digital entry. Plan for both.
- **Legal:** paid entry with prizes can count as a contest or gambling depending on where players
  are. Get advice before switching payments on.

## Outcomes: quests won and failed

When a quest ends, everyone who took part gets an outcome for the scoreboard:

| Goal | Won | Completed | Failed |
|---|---|---|---|
| `target` | reached the target | — | didn't |
| `race` | finished 1st | finished, not 1st | didn't finish |
| `leaderboard` | 1st | earned place points (2nd, 3rd…) | the rest |

- Wins and completions count as soon as they happen (they can't be undone); failures only once
  the quest ends.
- A team quest's outcome counts for the team and for each member who took part. A player's own
  quest result also counts towards their team's record, like their points.
- `QuestRules.outcomes()` gives one quest's outcomes; `QuestRules.outcomeTotals()` adds them up
  per player and team (won / completed / failed).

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

## How it fits together

The rules are pure: records in, standings and awards out. Server side (the quest service, `packages/quest-engine/src/server.js`), built:

- `processSession` records GPS markers reached and flag captures (via `QuestRules.markerHits` and
  `QuestRules.flagCaptures`) while processing each activity.
- `entry.enter` / `entry.withdraw` (quests API, function `quests_v1`) write `entries/{questId}_{userId}` with the
  server's time; while payments are off every entry is free; with payments on, paid entry is refused until payments are built.
- `evaluateQuests` (every 5 minutes) runs `QuestRules.settle()` for each started, unfinalized quest:
  saves `live` standings on the quest, writes each point award to `points` and each outcome to
  `questOutcomes` once (stable IDs), keeps running totals on players and teams (`questPoints`,
  `questsWon`, `questsCompleted`, `questsFailed`), and 15 minutes after the end freezes `final`
  standings and marks the quest `finalized`.

Original plan, for reference:

1. **Markers (server).** When processing an activity, the server runs `QuestRules.markerHits()`
   for each live quest with markers and stores the hits as `questEvents` (`kind: 'marker'`). Any
   valid activity counts, whether or not it claimed land.
2. **Points and outcomes (server).** A scheduled function evaluates live quests every few minutes
   and when they end, records outcomes (won / completed / failed), writes new awards to a `points`
   collection (`{ questId, playerId, teamId, points, reason }`,
   one per award, never duplicated), and keeps running totals on players and teams. When a quest
   ends, its final standings are frozen on the quest (needed for `areaHeld`, which is a
   point-in-time value).
3. **App.** Quest cards show progress bars, completion times and points, and an **Enter quest**
   button for entry quests; the stats banner and ranks gain quest points and **quests won / failed**
   for players and teams.
4. **Admin page (feature/admin-quests).** Forms built from `QUEST_METRICS`, `QUEST_GOALS` and the
   rules table: pick a metric, participants and goal, then only the relevant settings appear, plus
   map tools for flags, markers and areas.

## Players' view and lasting results

The app's Quests tab has three views:
- **Participating** (the default): quests the player has entered, and open quests they or their
  team have scored in. Shows progress and standings.
- **Available**: quests they could join, with the cost to enter. That's free, a fee (free while
  payments are off), or "no entry needed" for open quests.
- **Past results**: one card per finished quest they took part in. It shows the dates, goal, their
  outcome, rank, score and points, and the winner.

Past results come from `questResults/{questId}_{userId}`, which the server writes when a quest's
results are final.
- **Deleted quests:** the results survive. A quest deleted before it ends gives its entrants a
  "cancelled" result.
- **Finished quests from before this feature** get their results on the next scoring run.
- **Hiding:** players can hide results from their own list and show them again. That's the only
  field they can change.

## Decisions

- **Quest points and territory are separate rankings**, not one combined score.
- **Points stay with the team a player was on when they earned them**, even if they later switch
  teams (as with land).
- **One activity counts for every quest it qualifies for**, so players can be in several quests at
  once.
- **Entry fees** are part of the design for the final version, but switched off (free) during
  development and testing.

## Open questions

- Should a player's own quest results (wins and failures) count towards their **team's** won/failed
  record, or only team quests? (Currently both, matching points.)
- Should failing a quest ever **cost** points? (Currently no.)
