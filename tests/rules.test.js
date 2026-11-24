// Rules tests: territory creation and conflicts, speed, teams, GPX, quests and the server claim
// engine. Pure code, no database. Run with `npm test`.
// @vitest-environment happy-dom
// (GPX parsing uses the browser's DOMParser)

import { test } from 'vitest';
import * as turf from '@turf/turf';
import { QUEST_METRICS, QUEST_SETTLE_GRACE_MS, QuestRules } from '@questconquer/quest-engine';
import {
  RULES, TerritoryLib, ConflictResolver, ClaimEngine, GPX, landLeaderboard, activityCategories, categoryOf, minLoopKmOf,
  installTerritoryQuests, territoryQuestHooks, flagCaptures, flagHolder
} from '@questconquer/territory';

installTerritoryQuests();

function assert(condition, message) {
    if (!condition) throw new Error(message);
}
function near(actual, expected, tolerance, label) {
    assert(Math.abs(actual - expected) <= tolerance, `${label}: expected ${expected} ±${tolerance}, got ${actual}`);
}

// Geometry helpers: offsets in km from Nyack, NY
const LAT0 = 41.0926, LNG0 = -73.9182;
const KM_LAT = 1 / 110.574;
const KM_LNG = 1 / (111.320 * Math.cos(LAT0 * Math.PI / 180));
const at = (xKm, yKm) => [LAT0 + yKm * KM_LAT, LNG0 + xKm * KM_LNG]; // [lat, lng]

// Closed route around a rectangle, with a point every stepKm
function rectRoute(x, y, w, h, stepKm = 0.05) {
    const corners = [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]];
    const pts = [];
    for (let i = 0; i < 4; i++) {
        const [ax, ay] = corners[i], [bx, by] = corners[i + 1];
        const n = Math.max(1, Math.round(Math.hypot(bx - ax, by - ay) / stepKm));
        for (let k = 0; k < n; k++) pts.push(at(ax + (bx - ax) * k / n, ay + (by - ay) * k / n));
    }
    pts.push(at(x, y));
    return pts;
}
const rect = (x, y, w, h) => TerritoryLib.buildTerritory(rectRoute(x, y, w, h)).feature;
// Exact area (km²) of a polygon given by [x, y] km corners
const ringArea = corners => turf.area(turf.polygon([corners.map(([x, y]) => { const p = at(x, y); return [p[1], p[0]]; })])) / 1e6;
// Area added by the outer half of the walked strip along a perimeter of this many km
const halfStrip = km => km * RULES.PATH_WIDTH_M / 2 / 1000;
const territory = (id, userId, feature) => ({ id, userId, userName: userId, feature });

// --- Territory creation ---

test('1.2 km square loop is valid with correct area', () => {
    const v = TerritoryLib.validateRoute(rectRoute(0, 0, 1.2, 1.2));
    assert(v.valid, v.errors.join(', '));
    near(v.territory.area, ringArea([[0, 0], [1.2, 0], [1.2, 1.2], [0, 1.2], [0, 0]]) + halfStrip(4.8), 0.001, 'area km² (square + outer half of 3m path)');
});

test('Minimum perimeter: a 750m square (3 km around) qualifies', () => {
    const v = TerritoryLib.validateRoute(rectRoute(0, 0, 0.75, 0.75));
    assert(v.valid, v.errors.join(', '));
    near(v.territory.loopPerimeterKm, 3.0, 0.03, 'perimeter km');
});

test('Minimum perimeter: a 700m square (2.8 km around) is rejected as too short', () => {
    const v = TerritoryLib.validateRoute(rectRoute(0, 0, 0.7, 0.7));
    assert(!v.valid && v.errors.some(e => e.includes('Loop too short')), v.errors.join(', '));
});

test('Minimum perimeter: a long thin 3 km loop qualifies even though its area is tiny', () => {
    const v = TerritoryLib.validateRoute(rectRoute(0, 0, 1.45, 0.06, 0.02));
    assert(v.valid, v.errors.join(', '));
    assert(v.territory.area < 0.1, `area ${v.territory.area}`);
});

test('Minimum perimeter: an out-and-back spur does not add to the loop perimeter', () => {
    const pts = [[0, 0], [0.7, 0], [0.7, 0.35], [2.7, 0.35], [0.7, 0.35], [0.7, 0.7], [0, 0.7], [0, 0]].map(([x, y]) => at(x, y));
    const v = TerritoryLib.validateRoute(pts);
    near(v.territory.loopPerimeterKm, 2.8, 0.03, 'perimeter km (2 km spur ignored)');
    assert(!v.valid, 'a 2.8 km loop with a long spur should not qualify');
});

test('Minimum perimeter can be changed (organiser setting)', () => {
    const saved = RULES.MIN_PERIMETER_KM;
    try {
        RULES.MIN_PERIMETER_KM = 5;
        assert(!TerritoryLib.validateRoute(rectRoute(0, 0, 1.2, 1.2)).valid, '4.8 km loop accepted with a 5 km minimum');
        RULES.MIN_PERIMETER_KM = 2;
        assert(TerritoryLib.validateRoute(rectRoute(0, 0, 0.6, 0.6)).valid, '2.4 km loop rejected with a 2 km minimum');
    } finally {
        RULES.MIN_PERIMETER_KM = saved;
    }
});

test('Loop ending 8m from start is closed', () => {
    const pts = rectRoute(0, 0, 1.2, 1.2);
    pts[pts.length - 1] = at(0.008, 0);
    const v = TerritoryLib.validateRoute(pts);
    assert(v.valid, v.errors.join(', '));
});

test('Loop ending 50m from start is rejected', () => {
    const pts = rectRoute(0, 0, 1.2, 1.2);
    pts[pts.length - 1] = at(0, 0.05);
    const v = TerritoryLib.validateRoute(pts);
    assert(!v.valid && v.errors.some(e => e.includes('No loop')), 'expected no-loop error');
});

test('Time limit: 7h59m ok, 8h01m exceeded', () => {
    const hour = 3600 * 1000;
    assert(!TerritoryLib.checkTimeLimit(Date.now() - 7.98 * hour).exceeded, '7h59m flagged as exceeded');
    assert(TerritoryLib.checkTimeLimit(Date.now() - 8.02 * hour).exceeded, '8h01m not flagged');
});

// --- Polygon processing ---

test('Douglas-Peucker removes 3m GPS jitter on a straight line', () => {
    const pts = [];
    for (let i = 0; i <= 200; i++) pts.push(at(i * 0.01, (i % 2 ? 0.003 : -0.003)));
    const simplified = TerritoryLib.simplifyRoute(pts, 10);
    assert(simplified.length === 2, `expected 2 points, got ${simplified.length}`);
});

test('Douglas-Peucker keeps a 15m deviation (east-west same as north-south)', () => {
    const ns = [at(0, 0), at(0.015, 0.5), at(0, 1)];
    const ew = [at(0, 0), at(0.5, 0.015), at(1, 0)];
    assert(TerritoryLib.simplifyRoute(ns, 10).length === 3, 'north-south deviation dropped');
    assert(TerritoryLib.simplifyRoute(ew, 10).length === 3, 'east-west deviation dropped');
});

test('Concave (C-shaped) route claims only what it encloses', () => {
    // 2x2 km square with a 1.4 x 1 km notch cut from the right side = 4 - 1.4 = 2.6 km²
    const corners = [[0, 0], [2, 0], [2, 0.5], [0.6, 0.5], [0.6, 1.5], [2, 1.5], [2, 2], [0, 2], [0, 0]];
    const t = TerritoryLib.buildTerritory(corners.map(([x, y]) => at(x, y)));
    assert(!t.selfIntersecting, 'C shape flagged as self-intersecting');
    near(t.area, ringArea(corners) + halfStrip(10.8), 0.002, 'area km² (notch not claimed)');
});

test('Figure-8 route claims both lobes', () => {
    // Bow-tie crossing at (1,1): two triangular lobes of 1 km² each
    const pts = [[0, 0], [2, 2], [2, 0], [0, 2], [0, 0]].map(([x, y]) => at(x, y));
    const t = TerritoryLib.buildTerritory(pts);
    assert(t.selfIntersecting, 'figure-8 not detected as self-intersecting');
    near(t.area, 2, 0.05, 'area km² (both lobes)');
});

test('Route that loops around twice uses the outer boundary', () => {
    // 2 km square, back through the start point, then a 1 km square inside it
    const outer = rectRoute(0, 0, 2, 2, 0.5);
    const inner = rectRoute(0.5, 0.5, 1, 1, 0.5);
    const t = TerritoryLib.buildTerritory([...outer, ...inner, at(0, 0)]);
    near(t.area, 4, 0.05, 'area km²');
    assert(t.feature.geometry.type === 'Polygon' && t.feature.geometry.coordinates.length === 1, 'expected one ring with no holes');
});

test('Out-and-back spur (dead-end street) adds a 3m wide strip', () => {
    const pts = [[0, 0], [2, 0], [2, 1], [3, 1], [2, 1], [2, 2], [0, 2], [0, 0]].map(([x, y]) => at(x, y));
    const t = TerritoryLib.buildTerritory(pts);
    const spur = 1 * RULES.PATH_WIDTH_M / 1000; // 1 km long, 3 m wide
    near(t.area, TerritoryLib.areaKm2(rect(0, 0, 2, 2)) + spur, 0.0005, 'area km²');
});

test('Crossing an earlier street in the same session counts every enclosed pocket', () => {
    // Out along y=0, up and round, then back down across the first street at (0.5, 0)
    // Pockets: 1 x 1.5 km above the crossing and 0.5 x 0.5 km below it
    const pts = [[0, 0], [1.5, 0], [1.5, 1.5], [0.5, 1.5], [0.5, -0.5], [0, -0.5], [0, 0]].map(([x, y]) => at(x, y));
    const t = TerritoryLib.buildTerritory(pts);
    assert(t.selfIntersecting, 'crossover not detected');
    const pockets = ringArea([[0.5, 0], [1.5, 0], [1.5, 1.5], [0.5, 1.5], [0.5, 0]]) + ringArea([[0, 0], [0.5, 0], [0.5, -0.5], [0, -0.5], [0, 0]]);
    near(t.area, pockets + halfStrip(7), 0.003, 'area km²');
    assert(t.feature.geometry.type === 'Polygon' && t.feature.geometry.coordinates.length === 1, 'expected one shape with no holes');
});

// --- Loops anywhere in a session ---

const walk = (...xy) => xy.map(([x, y]) => at(x, y));

test('A loop that passes the start and continues to a destination counts (the way on isn\'t claimed)', () => {
    // 1.2 km square back through the start, then 1 km on to a destination
    const corners = [[0, 0], [1.2, 0], [1.2, 1.2], [0, 1.2], [0, 0]];
    const p = ConflictResolver.planClaim(walk(...corners, [0, -1]), [], 'alice');
    assert(p.valid && p.kind === 'loop' && p.ownerId === 'alice', p.errors.join(', '));
    near(p.area, ringArea(corners) + halfStrip(4.8), 0.002, 'loop + its path km²');
});

test('The way to the first loop and back from the last is left out, so land never leads home', () => {
    // From home 1 km south of the park, around the park, and home again the same way
    const home = [0, -1];
    const corners = [[0, 0], [1.2, 0], [1.2, 1.2], [0, 1.2], [0, 0]];
    const p = ConflictResolver.planClaim(walk(home, ...corners, home), [], 'alice');
    assert(p.valid && p.kind === 'loop', p.errors.join(', '));
    near(p.area, ringArea(corners) + halfStrip(4.8), 0.002, 'loop + its path km²');
    const covers = ([x, y]) => { const c = at(x, y); return turf.booleanPointInPolygon(turf.point([c[1], c[0]]), p.feature); };
    assert(!covers(home) && !covers([0, -0.5]) && !covers([0, -0.05]), 'the way from home is not land');
    assert(covers([0.6, 0.6]), 'the park is land');
});

test('Passing within 8m of an earlier point closes a loop without touching it', () => {
    // North, east, south, then west to 8m short of the start, then on 1 km south
    const p = ConflictResolver.planClaim(walk([0, 0], [0, 1.2], [1.2, 1.2], [1.2, 0], [0.008, 0], [0.008, -1]), [], 'alice');
    assert(p.valid && p.kind === 'loop', p.errors.join(', '));
    near(p.area, 1.44, 0.03, 'area km²');
});

test('Passing 20m from an earlier point does not close a loop', () => {
    const p = ConflictResolver.planClaim(walk([0, 0], [0, 1.2], [1.2, 1.2], [1.2, 0], [0.02, 0], [0.02, -1]), [], 'alice');
    assert(!p.valid && p.errors[0].includes('No loop'), p.errors.join(', '));
});

test('Two 1.5 km loops joined by an out-and-back qualify together and score the area inside the loops', () => {
    const a = [[0, 0], [0.38, 0], [0.38, 0.38], [0, 0.38], [0, 0]];
    const b = [[1.38, 0], [1.76, 0], [1.76, 0.38], [1.38, 0.38], [1.38, 0]];
    // Loop A, out along a 1 km street to loop B, loop B, back along the same street
    const p = ConflictResolver.planClaim(walk(...a, [1.38, 0], ...b, [0, 0]), [], 'alice');
    assert(p.valid, p.errors.join(', '));
    near(p.perimeterKm, 2 * 1.52, 0.03, 'combined loop perimeter km (connector not counted)');
    const insideLoops = ringArea(a) + ringArea(b);
    assert(p.area > insideLoops && p.area < insideLoops + 0.015, `scored ${p.area} vs loops ${insideLoops}`);
});

test('A long connector does not make short loops qualify', () => {
    const a = [[0, 0], [0.3, 0], [0.3, 0.3], [0, 0.3], [0, 0]];
    const b = [[2.3, 0], [2.6, 0], [2.6, 0.3], [2.3, 0.3], [2.3, 0]];
    const p = ConflictResolver.planClaim(walk(...a, [2.3, 0], ...b, [0, 0]), [], 'alice');
    assert(!p.valid && p.errors[0].includes('Loop too short'), p.errors.join(', '));
});

test('Two loops joined by a street, finishing at the second loop, both count', () => {
    const loopA = [[0, 0], [0.8, 0], [0.8, 0.8], [0, 0.8], [0, 0]];
    const loopB = [[1.3, 0.4], [1.3, 0], [2.1, 0], [2.1, 0.8], [1.3, 0.8], [1.3, 0.4]];
    const p = ConflictResolver.planClaim(walk(...loopA, [0.8, 0], [0.8, 0.4], ...loopB), [], 'alice');
    assert(p.valid && p.kind === 'loop', p.errors.join(', '));
    const loopsOnly = ringArea(loopA) + ringArea([[1.3, 0], [2.1, 0], [2.1, 0.8], [1.3, 0.8], [1.3, 0]]);
    assert(p.area > loopsOnly && p.area < loopsOnly + 0.03, `area ${p.area} vs loops ${loopsOnly}`);
    assert(p.feature.geometry.type === 'Polygon', 'loops not joined by the street');
});

test('Out-and-back walk with no loop covers only its strip', () => {
    const pts = [[0, 0], [1, 0], [0, 0.002]].map(([x, y]) => at(x, y));
    const t = TerritoryLib.buildTerritory(pts);
    assert(t.area < 0.01, `area ${t.area}`);
});

// --- Storage ---

test('Geometry round-trips through Firestore format', () => {
    const f = rect(0, 0, 1.2, 1.2);
    const back = TerritoryLib.deserializeTerritory({ geometry: TerritoryLib.serializeGeometry(f) });
    near(TerritoryLib.areaKm2(back), TerritoryLib.areaKm2(f), 1e-9, 'area km²');
});

test('Legacy "lat,lng|lat,lng" polygon strings are still readable', () => {
    const ring = rectRoute(0, 0, 1.2, 1.2, 0.6).slice(0, -1);
    const back = TerritoryLib.deserializeTerritory({ polygon: ring.map(p => `${p[0]},${p[1]}`).join('|') });
    near(TerritoryLib.areaKm2(back), 1.44, 0.01, 'area km²');
});

// --- Claims and conflicts ---

test('Claim on empty map is isolated', () => {
    const r = ConflictResolver.resolveClaim(rect(0, 0, 1.2, 1.2), [], 'alice');
    assert(r.type === 'isolated', `type ${r.type}`);
});

test('Claim far from other territories is isolated', () => {
    const r = ConflictResolver.resolveClaim(rect(0, 0, 1.2, 1.2), [territory('b1', 'bob', rect(5, 5, 1.2, 1.2))], 'alice');
    assert(r.type === 'isolated' && r.changes.length === 0, `type ${r.type}`);
});

test('Edge breakthrough: claimant takes the overlap, opponent keeps the rest', () => {
    const bob = territory('b1', 'bob', rect(0, 0, 2, 2));
    const r = ConflictResolver.resolveClaim(rect(1, 0.5, 2, 1), [bob], 'alice');
    assert(r.type === 'breakthrough', `type ${r.type}`);
    assert(r.changes.length === 1 && r.changes[0].action === 'clip', 'expected bob clipped');
    near(r.changes[0].areaLost, 1, 0.02, 'area lost km²');
    near(r.changes[0].area, 3, 0.05, 'bob remaining km² (nominal; includes path strip)');
});

test('Resistance: loop entirely inside opponent cuts an enclave', () => {
    const bob = territory('b1', 'bob', rect(0, 0, 4, 4));
    const claim = rect(1, 1, 1.5, 1.5);
    const r = ConflictResolver.resolveClaim(claim, [bob], 'alice');
    assert(r.type === 'resistance', `type ${r.type}`);
    near(r.changes[0].areaLost, TerritoryLib.areaKm2(claim), 0.001, 'area lost km²');
    near(r.changes[0].area, TerritoryLib.areaKm2(bob.feature) - TerritoryLib.areaKm2(claim), 0.001, 'bob remaining km²');
    assert(r.changes[0].feature.geometry.coordinates.length === 2, 'expected bob to have a hole');
});

test('Claim covering all of an opponent territory deletes it', () => {
    const bob = territory('b1', 'bob', rect(1, 1, 1, 1));
    const r = ConflictResolver.resolveClaim(rect(0, 0, 3, 3), [bob], 'alice');
    assert(r.changes[0].action === 'delete', `action ${r.changes[0].action}`);
    near(r.changes[0].areaLost, 1, 0.02, 'area lost km²');
});

test('Claim splitting an opponent leaves a two-part territory', () => {
    const bob = territory('b1', 'bob', rect(0, 0, 3, 1));
    const r = ConflictResolver.resolveClaim(rect(1, -0.5, 1, 2), [bob], 'alice');
    assert(r.changes[0].feature.geometry.type === 'MultiPolygon', 'expected MultiPolygon remnant');
    near(r.changes[0].area, 2, 0.02, 'bob remaining km²');
});

test('Expansion: overlapping own territory merges into one', () => {
    const mine = territory('a1', 'alice', rect(0, 0, 1.2, 1.2));
    const r = ConflictResolver.resolveClaim(rect(1, 0, 1.2, 1.2), [mine], 'alice');
    assert(r.type === 'expansion', `type ${r.type}`);
    assert(r.mergedIds.includes('a1'), 'a1 not merged');
    near(r.area, 2.2 * 1.2, 0.04, 'merged area km² (nominal; includes path strip)');
    assert(r.feature.geometry.type === 'Polygon', 'expected a single polygon');
});

test('Expansion: own territory 5m away (GPS drift) still merges', () => {
    const mine = territory('a1', 'alice', rect(0, 0, 1.2, 1.2));
    const r = ConflictResolver.resolveClaim(rect(1.205, 0, 1.2, 1.2), [mine], 'alice');
    assert(r.mergedIds.includes('a1'), 'a1 not merged');
});

test('Own territory 100m away is not merged', () => {
    const mine = territory('a1', 'alice', rect(0, 0, 1.2, 1.2));
    const r = ConflictResolver.resolveClaim(rect(1.3, 0, 1.2, 1.2), [mine], 'alice');
    assert(r.type === 'isolated' && r.mergedIds.length === 0, `type ${r.type}`);
});

test('GPS drift: 5m overlap with opponent border is not a breakthrough', () => {
    const bob = territory('b1', 'bob', rect(0, 0, 1.2, 1.2));
    const r = ConflictResolver.resolveClaim(rect(1.195, 0, 1.2, 1.2), [bob], 'alice');
    assert(r.type === 'isolated' && r.changes.length === 0, `type ${r.type}`);
    assert(!turf.intersect(r.feature, bob.feature) || turf.area(turf.intersect(r.feature, bob.feature)) < 1, 'sliver not given back to bob');
});

// --- Expansion and first acquisition ---

const route = (...xy) => xy.map(([x, y]) => at(x, y));
// Open route off the east edge of rect(0,0,2,2): encloses 1.2 x 1.2 km
const eastBulge = () => route([2, 0.4], [3.2, 0.4], [3.2, 1.6], [2, 1.6]);

test('A new player with no land can expand a teammate\'s land, sharing the credit', () => {
    const bob = territory('b1', 'bob', rect(0, 0, 2, 2));
    const p = ConflictResolver.planClaim(eastBulge(), [bob], 'alice', ['bob']);
    assert(p.valid && p.kind === 'expansion' && p.ownerId === 'bob' && p.sharedWith === 'alice', p.errors.join(', '));
});

test('First territory must be a closed loop, or expand a teammate\'s land', () => {
    const bob = territory('b1', 'bob', rect(0, 0, 2, 2));
    const p = ConflictResolver.planClaim(eastBulge(), [bob], 'alice', []);
    assert(!p.valid && p.errors[0].includes('first territory must include a loop'), p.errors.join(', '));
});

test('Shared credit: the claimant gets half of a teammate expansion; owner and sharer both lose it when it is taken', () => {
    const bobLand = rect(0, 0, 2, 2);
    const bob = { ...territory('b1', 'bob', bobLand), teamId: 'red', area: TerritoryLib.areaKm2(bobLand) };
    const { points, times } = timedPath([2, 0.4], [[3.2, 0.4, 5], [3.2, 1.6, 5], [2, 1.6, 5]]);
    const players = { alice: { name: 'Alice', teamId: 'red' }, bob: { name: 'Bob', teamId: 'red' } };
    const { outcome, writes } = ClaimEngine.evaluate({
        activity: { sessionId: 's1', userId: 'alice', userName: 'Alice', mode: 'gps', points, times: times.map(t => t + T_START), startedAt: T_START, finishedAt: T_START + times[times.length - 1] },
        territories: [bob], players, newTerritoryId: 'new1', now: Date.now()
    });
    assert(outcome.result === 'claimed' && outcome.ownerId === 'bob', outcome.reason);
    const gain = writes.ledger.filter(e => e.reason === 'gain');
    const alices = gain.find(e => e.userId === 'alice');
    const bobs = gain.find(e => e.userId === 'bob');
    assert(alices && bobs && Math.abs(alices.delta - bobs.delta) < 1e-9, 'gain split 50/50');
    assert(writes.teamScores.reduce((s, t) => s + t.delta, 0) > 0, 'team counts all of it');
    const merged = writes.territory.data;
    assert(merged.userId === 'bob' && Math.abs(merged.credit.alice - alices.delta) < 1e-9 && merged.creditIds.includes('alice'), 'credit on the territory');
    const board = landLeaderboard([{ id: 'new1', ...merged }], 10);
    const total = merged.area;
    assert(Math.abs(board.find(e => e.playerId === 'alice').total - alices.delta) < 1e-9, 'leaderboard share');
    assert(Math.abs(board.find(e => e.playerId === 'bob').total - (total - alices.delta)) < 1e-9, 'owner keeps the rest');

    // A rival takes part of it: both lose in proportion
    const shared = { id: 'new1', userId: 'bob', teamId: 'red', area: merged.area, credit: merged.credit, feature: TerritoryLib.deserializeTerritory(merged) };
    const result = ConflictResolver.resolveClaim(rect(1, 0.5, 3, 1), [shared], 'cara', [], 'blue');
    const losses = ConflictResolver.ledgerEntries(result, 'cara', [shared], 'blue').filter(e => e.reason === 'loss');
    const lost = result.changes[0].areaLost;
    assert(losses.length === 2 && Math.abs(losses.reduce((s, e) => s + e.delta, 0) + lost) < 1e-9, 'both shares lose');
    assert(Math.abs(losses.find(e => e.userId === 'alice').delta + lost * merged.credit.alice / merged.area) < 1e-9, 'in proportion');
});

test('Closed loop is credited to the player', () => {
    const p = ConflictResolver.planClaim(rectRoute(0, 0, 1.2, 1.2), [], 'alice');
    assert(p.valid && p.kind === 'loop' && p.ownerId === 'alice', p.errors.join(', '));
});

test('Open route from own boundary to own boundary expands territory', () => {
    const mine = territory('a1', 'alice', rect(0, 0, 2, 2));
    const p = ConflictResolver.planClaim(eastBulge(), [mine], 'alice');
    assert(p.valid && p.kind === 'expansion' && p.ownerId === 'alice', p.errors.join(', '));
    near(p.area, 1.44, 0.02, 'enclosed km²');
    const r = ConflictResolver.resolveClaim(p.feature, [mine], 'alice');
    assert(r.mergedIds.includes('a1') && r.feature.geometry.type === 'Polygon', 'not merged into one territory');
    near(r.area, TerritoryLib.areaKm2(mine.feature) + 1.44, 0.03, 'merged km²');
});

test('Expansion ends 5m outside the boundary (GPS drift) still close', () => {
    const mine = territory('a1', 'alice', rect(0, 0, 2, 2));
    const p = ConflictResolver.planClaim(route([2.005, 0.4], [3.2, 0.4], [3.2, 1.6], [2.004, 1.6]), [mine], 'alice');
    assert(p.valid && p.kind === 'expansion', p.errors.join(', '));
});

test('Expansion ending 50m from any boundary is rejected', () => {
    const mine = territory('a1', 'alice', rect(0, 0, 2, 2));
    const p = ConflictResolver.planClaim(route([2, 0.4], [3.2, 0.4], [3.2, 1.6], [2.05, 1.6]), [mine], 'alice');
    assert(!p.valid && p.errors[0].includes('end is'), p.errors.join(', '));
});

test('Expansion starting inside own territory works', () => {
    const mine = territory('a1', 'alice', rect(0, 0, 2, 2));
    const p = ConflictResolver.planClaim(route([1.5, 0.4], [3.2, 0.4], [3.2, 1.6], [1.5, 1.6]), [mine], 'alice');
    assert(p.valid && p.kind === 'expansion', p.errors.join(', '));
    near(p.area, 1.44, 0.02, 'enclosed km² (ground already owned not counted)');
});

test('Expansion that encloses nothing is rejected', () => {
    const mine = territory('a1', 'alice', rect(0, 0, 2, 2));
    const p = ConflictResolver.planClaim(route([2, 1], [3, 1], [3, 1.01], [2, 1.02]), [mine], 'alice');
    assert(!p.valid, 'out-and-back path accepted');
});

test('Expansion closing the mouth of a C-shaped territory claims the inside of the C', () => {
    const c = TerritoryLib.buildTerritory(route([0, 0], [2, 0], [2, 0.5], [0.6, 0.5], [0.6, 1.5], [2, 1.5], [2, 2], [0, 2], [0, 0])).feature;
    const mine = territory('a1', 'alice', c);
    const p = ConflictResolver.planClaim(route([2, 0.25], [3, 0.25], [3, 1.75], [2, 1.75]), [mine], 'alice');
    assert(p.valid, p.errors.join(', '));
    near(p.area, 1 * 1.5 + 1.4, 0.04, 'enclosed km²');
});

test('Expansion is judged on the distance walked: a 2.4 km walk is rejected even though it adds land', () => {
    const mine = territory('a1', 'alice', rect(0, 0, 2, 2));
    const p = ConflictResolver.planClaim(route([2, 0.4], [2.6, 0.4], [2.6, 1.6], [2, 1.6]), [mine], 'alice');
    assert(!p.valid && p.errors[0].includes('Expansion walk too short'), p.errors.join(', '));
});

test('Expansion counts only the walked part, not the existing border it closes against', () => {
    const mine = territory('a1', 'alice', rect(0, 0, 2, 2));
    // 2.1 km walked; the new area's outline is 3.6 km, but 1.5 km of that is existing border
    const short = ConflictResolver.planClaim(route([2, 0.2], [2.3, 0.2], [2.3, 1.7], [2, 1.7]), [mine], 'alice');
    assert(!short.valid && short.errors[0].includes('Expansion walk too short'), short.errors.join(', '));
    // 3.1 km walked qualifies
    const longer = ConflictResolver.planClaim(route([2, 0.2], [2.8, 0.2], [2.8, 1.7], [2, 1.7]), [mine], 'alice');
    assert(longer.valid && longer.kind === 'expansion', longer.errors.join(', '));
});

test("Expansion off only a teammate's boundary is credited to the teammate", () => {
    const mine = territory('a1', 'alice', rect(10, 10, 1.2, 1.2));
    const bob = territory('b1', 'bob', rect(0, 0, 2, 2));
    const p = ConflictResolver.planClaim(eastBulge(), [mine, bob], 'alice', ['bob']);
    assert(p.valid && p.ownerId === 'bob', `owner ${p.ownerId} ${p.errors.join(', ')}`);
    const r = ConflictResolver.resolveClaim(p.feature, [mine, bob], p.ownerId);
    assert(r.mergedIds.includes('b1') && !r.mergedIds.includes('a1'), 'should merge into bob only');
});

test("Expansion touching own and teammate's boundary is credited to the player", () => {
    const bob = territory('b1', 'bob', rect(0, 0, 2, 2));
    const mine = territory('a1', 'alice', rect(0, 2, 2, 2));
    const p = ConflictResolver.planClaim(route([2, 1], [3.2, 1], [3.2, 3], [2, 3]), [mine, bob], 'alice', ['bob']);
    assert(p.valid && p.ownerId === 'alice', `owner ${p.ownerId} ${p.errors.join(', ')}`);
    near(p.area, 1.2 * 2, 0.03, 'enclosed km²');
});

test("Can't expand off a non-teammate's boundary", () => {
    const mine = territory('a1', 'alice', rect(10, 10, 1.2, 1.2));
    const charlie = territory('c1', 'charlie', rect(0, 0, 2, 2));
    const p = ConflictResolver.planClaim(eastBulge(), [mine, charlie], 'alice', ['bob']);
    assert(!p.valid, 'expanded off an opponent');
});

test('Expansion that encloses opponent territory takes it', () => {
    const mine = territory('a1', 'alice', rect(0, 0, 2, 2));
    const charlie = territory('c1', 'charlie', rect(2.3, 0.7, 0.5, 0.5));
    const p = ConflictResolver.planClaim(eastBulge(), [mine, charlie], 'alice');
    const r = ConflictResolver.resolveClaim(p.feature, [mine, charlie], 'alice');
    assert(r.changes.length === 1 && r.changes[0].action === 'delete', 'charlie not consumed');
});

test("A player's first territory can be an enclave entirely inside another team's land", () => {
    const charlie = { ...territory('c1', 'charlie', rect(0, 0, 4, 4)), teamId: 'blue' };
    const p = ConflictResolver.planClaim(rectRoute(1, 1, 1.5, 1.5), [charlie], 'alice', []);
    assert(p.valid && p.kind === 'loop', p.errors.join(', '));
    const r = ConflictResolver.resolveClaim(p.feature, [charlie], 'alice', [], 'red');
    assert(r.type === 'resistance' && r.changes[0].action === 'clip', `type ${r.type}`);
    near(r.claimArea, 2.25, 0.03, 'enclave km²');
});

// --- Speed limit (no motorised transport) ---

// Route from start through legs [x, y, km/h], a point every 10m, timestamped for that speed
function timedPath(start, legs, stepKm = 0.01) {
    const points = [at(...start)];
    const times = [0];
    let [x, y] = start;
    let t = 0;
    for (const [tx, ty, kmh] of legs) {
        const len = Math.hypot(tx - x, ty - y);
        const n = Math.max(1, Math.round(len / stepKm));
        for (let k = 1; k <= n; k++) {
            points.push(at(x + (tx - x) * k / n, y + (ty - y) * k / n));
            t += (len / n) / kmh * 3600e3;
            times.push(t);
        }
        [x, y] = [tx, ty];
    }
    return { points, times };
}
const squareAt = kmh => timedPath([0, 0], [[1.2, 0, kmh], [1.2, 1.2, kmh], [0, 1.2, kmh], [0, 0, kmh]]);

test('Walking pace (5 km/h ≈ 3 mph) passes the speed check', () => {
    const { points, times } = squareAt(5);
    const s = TerritoryLib.checkSpeed(points, times);
    assert(s.ok, `flagged at ${s.maxSpeedMph}`);
    near(s.maxSpeedMph, 3.1, 0.2, 'max mph');
});

test('Cycling at 14 mph passes', () => {
    const { points, times } = squareAt(22.5);
    assert(TerritoryLib.checkSpeed(points, times).ok, 'flagged');
});

test('Sustained 16 mph is rejected', () => {
    const { points, times } = squareAt(25.75);
    const s = TerritoryLib.checkSpeed(points, times);
    assert(!s.ok, 'not flagged');
    near(s.violation.speedMph, 16, 0.3, 'violation mph');
});

test('A 1-minute car ride (40 mph) in the middle of a walk is caught', () => {
    const { points, times } = timedPath([0, 0], [[1.2, 0, 5], [1.2, 1.2, 64], [0, 1.2, 5], [0, 0, 5]]);
    const s = TerritoryLib.checkSpeed(points, times);
    assert(!s.ok, 'car ride not flagged');
    assert(s.violation.speedMph > 35, `violation only ${s.violation.speedMph} mph`);
});

test('A single 50m GPS jump during a walk is not flagged', () => {
    const { points, times } = squareAt(5);
    const k = 60;
    points[k] = [points[k][0] + 0.05 * KM_LAT, points[k][1]];
    assert(TerritoryLib.checkSpeed(points, times).ok, 'GPS jump flagged as speeding');
});

test('An activity shorter than a minute is checked on its average', () => {
    const { points, times } = timedPath([0, 0], [[0.4, 0, 48]]);
    const s = TerritoryLib.checkSpeed(points, times);
    assert(!s.ok, 'short fast burst not flagged');
    near(s.maxSpeedMph, 29.8, 0.5, 'mph');
});

test('Recent speed reads the last minute', () => {
    const { points, times } = timedPath([0, 0], [[1, 0, 25], [1.5, 0, 5]]);
    near(TerritoryLib.recentSpeedMph(points, times), 3.1, 0.2, 'recent mph');
});

test('Too-fast route is rejected as a claim; untimed (click mode) route is not checked', () => {
    const { points, times } = squareAt(48);
    const timed = ConflictResolver.planClaim(points, [], 'alice', [], times);
    assert(!timed.valid && timed.tooFast && timed.errors[0].includes('Too fast'), timed.errors.join(', '));
    const untimed = ConflictResolver.planClaim(points, [], 'alice', []);
    assert(untimed.valid, untimed.errors.join(', '));
});

// --- Teammate protection ---

test("Loop over a teammate's land doesn't take it", () => {
    const bob = territory('b1', 'bob', rect(0, 0, 2, 2));
    const claim = rect(1, 0.5, 2, 1);
    const r = ConflictResolver.resolveClaim(claim, [bob], 'alice', ['bob']);
    assert(r.changes.length === 0, 'teammate lost land');
    near(r.claimArea, 1, 0.02, 'claim km² after cutting out teammate');
    assert(!turf.intersect(r.feature, bob.feature) || turf.area(turf.intersect(r.feature, bob.feature)) < 1, 'claim still overlaps teammate');
});

test('Loop entirely inside a teammate claims nothing', () => {
    const bob = territory('b1', 'bob', rect(0, 0, 4, 4));
    const r = ConflictResolver.resolveClaim(rect(1, 1, 1.5, 1.5), [bob], 'alice', ['bob']);
    assert(r.claimArea === 0 && r.changes.length === 0, `claimArea ${r.claimArea}`);
});

test('After leaving the team, the same loop takes the land', () => {
    const bob = territory('b1', 'bob', rect(0, 0, 2, 2));
    const r = ConflictResolver.resolveClaim(rect(1, 0.5, 2, 1), [bob], 'alice', []);
    assert(r.changes.length === 1, 'former teammate not affected');
});

test('Protection cuts teammate land but still takes from opponents', () => {
    const bob = territory('b1', 'bob', rect(0, 0, 1.5, 2));
    const charlie = territory('c1', 'charlie', rect(1.5, 0, 1.5, 2));
    const r = ConflictResolver.resolveClaim(rect(1, 0.5, 1, 1), [bob, charlie], 'alice', ['bob']);
    assert(r.changes.length === 1 && r.changes[0].userId === 'charlie', 'expected only charlie to lose land');
    near(r.changes[0].areaLost, 0.5, 0.02, 'charlie lost km²');
});

// --- Team ledger: land belongs to the team it was won for ---

const teamLand = (id, userId, feature, teamId) => ({ ...territory(id, userId, feature), teamId });

test('Ledger: new land credits the credit team, taken land debits the team it was won for', () => {
    const charlie = teamLand('c1', 'charlie', rect(0, 0, 2, 2), 'blue');
    const claim = rect(1, 0.5, 2, 1);
    const r = ConflictResolver.resolveClaim(claim, [charlie], 'alice', ['bob'], 'red');
    const entries = ConflictResolver.ledgerEntries(r, 'alice', [charlie], 'red');
    const red = entries.find(e => e.teamId === 'red');
    const blue = entries.find(e => e.teamId === 'blue');
    near(red.delta, TerritoryLib.areaKm2(claim), 0.001, 'red gain');
    near(blue.delta, -1, 0.02, 'blue loss');
});

test('Ledger: expansion credits only the newly added area', () => {
    const mine = teamLand('a1', 'alice', rect(0, 0, 2, 2), 'red');
    const p = ConflictResolver.planClaim(eastBulge(), [mine], 'alice');
    const r = ConflictResolver.resolveClaim(p.feature, [mine], 'alice', [], 'red');
    const entries = ConflictResolver.ledgerEntries(r, 'alice', [mine], 'red');
    assert(r.mergedIds.includes('a1'), 'same-team land not merged');
    assert(entries.length === 1, `expected 1 entry, got ${entries.length}`);
    near(entries[0].delta, 1.44, 0.03, 'red gain');
});

test('Ledger: land with no team still records the player gain and loss', () => {
    const diana = territory('d1', 'diana', rect(0, 0, 2, 2));
    const r = ConflictResolver.resolveClaim(rect(1, 0.5, 2, 1), [diana], 'erin');
    const entries = ConflictResolver.ledgerEntries(r, 'erin', [diana], null);
    assert(entries.length === 2 && entries.every(e => e.teamId === null), 'expected 2 teamless entries');
    assert(entries.find(e => e.userId === 'erin').delta > 0 && entries.find(e => e.userId === 'diana').delta < 0, 'wrong signs');
});

test('Defector: losing land debits the team it was won for, not their new team', () => {
    // Alice won this for red, then defected to green; charlie (blue) takes part of it
    const alice = teamLand('a1', 'alice', rect(0, 0, 2, 2), 'red');
    const r = ConflictResolver.resolveClaim(rect(1, 0.5, 2, 1), [alice], 'charlie', [], 'blue');
    const entries = ConflictResolver.ledgerEntries(r, 'charlie', [alice], 'blue');
    assert(r.changes.length === 1 && r.changes[0].userId === 'alice', 'alice did not lose the land');
    assert(entries.some(e => e.teamId === 'red' && e.delta < 0), 'red not debited');
    assert(!entries.some(e => e.teamId === 'green'), 'green debited');
});

test("Defector: new-team claim doesn't merge with land won for the old team", () => {
    const old = teamLand('a1', 'alice', rect(0, 0, 2, 2), 'red');
    const r = ConflictResolver.resolveClaim(rect(2, 0, 1.2, 1.2), [old], 'alice', [], 'green');
    assert(r.mergedIds.length === 0, 'merged across teams');
    assert(r.changes.length === 0, 'touching old land should not take it');
});

test('Defector: re-claiming old-team land moves it from the old team to the new one', () => {
    const old = teamLand('a1', 'alice', rect(0, 0, 2, 2), 'red');
    const claim = rect(1, 0.5, 2, 1);
    const r = ConflictResolver.resolveClaim(claim, [old], 'alice', [], 'green');
    const entries = ConflictResolver.ledgerEntries(r, 'alice', [old], 'green');
    near(entries.find(e => e.teamId === 'red').delta, -1, 0.02, 'red loss');
    near(entries.find(e => e.teamId === 'green').delta, TerritoryLib.areaKm2(claim), 0.001, 'green gain');
});

// --- Quests ---

const HOUR = 3600 * 1000;
const T0 = Date.UTC(2026, 9, 1);
const quest = (type, extra = {}) => ({ id: 'q1', type, startsAt: T0, endsAt: T0 + 7 * 24 * HOUR, includeTestMode: true, ...extra });

test('Quest status: upcoming, active, ended', () => {
    const q = quest('team_territory');
    assert(QuestRules.status(q, T0 - 1) === 'upcoming', 'not upcoming');
    assert(QuestRules.status(q, T0 + HOUR) === 'active', 'not active');
    assert(QuestRules.status(q, T0 + 8 * 24 * HOUR) === 'ended', 'not ended');
});

const ledger = [
    { teamId: 'red', userId: 'alice', delta: 3, timestamp: T0 + HOUR },
    { teamId: 'red', userId: 'bob', delta: 2, timestamp: T0 + 2 * HOUR },
    { teamId: 'blue', userId: 'charlie', delta: 4, timestamp: T0 + 3 * HOUR },
    { teamId: 'red', userId: 'alice', delta: -1, timestamp: T0 + 4 * HOUR },
    { teamId: 'blue', userId: 'charlie', delta: 50, timestamp: T0 - HOUR },          // before the quest
    { teamId: null, userId: 'diana', delta: 6, timestamp: T0 + HOUR }
];

test('Team territory quest sums net gains inside the window', () => {
    const s = QuestRules.standings(quest('team_territory'), { ledger }, T0 + 5 * HOUR);
    assert(s[0].key === 'team:red' && s[0].value === 4, JSON.stringify(s));
    assert(s[1].key === 'team:blue' && s[1].value === 4, JSON.stringify(s));
    assert(!s.some(x => x.key.includes('diana')), 'teamless player in team standings');
});

test('Player territory quest includes teamless players', () => {
    const s = QuestRules.standings(quest('player_territory'), { ledger }, T0 + 5 * HOUR);
    assert(s[0].key === 'player:diana' && s[0].value === 6, JSON.stringify(s));
});

test('Distance quest counts finished activities and respects test mode setting', () => {
    const activities = [
        { userId: 'alice', teamId: 'red', distanceKm: 5, mode: 'gps', counted: true, timestamp: T0 + HOUR },
        { userId: 'alice', teamId: 'red', distanceKm: 3, mode: 'click', counted: true, timestamp: T0 + HOUR },
        { userId: 'bob', teamId: 'red', distanceKm: 20, mode: 'gps', counted: false, timestamp: T0 + HOUR },   // over 8h
        { userId: 'charlie', teamId: 'blue', distanceKm: 6, mode: 'gps', counted: true, timestamp: T0 + HOUR }
    ];
    const withTest = QuestRules.standings(quest('player_distance'), { activities }, T0 + 5 * HOUR);
    assert(withTest[0].key === 'player:alice' && withTest[0].value === 8, JSON.stringify(withTest));
    const gpsOnly = QuestRules.standings(quest('player_distance', { includeTestMode: false }), { activities }, T0 + 5 * HOUR);
    assert(gpsOnly[0].key === 'player:charlie' && gpsOnly[0].value === 6, JSON.stringify(gpsOnly));
});

test('Capture the flag: hold time follows captures from the initial holder (a team quest skips teamless holders)', () => {
    const q = quest('capture_flag', { flags: [{ lat: 0, lng: 0, initialHolder: 'team:red' }] });
    const questEvents = [
        { questId: 'q1', flagIndex: 0, holderKey: 'team:blue', teamId: 'blue', userId: 'charlie', timestamp: T0 + 2 * HOUR },
        { questId: 'q1', flagIndex: 0, holderKey: 'player:diana', teamId: null, userId: 'diana', timestamp: T0 + 5 * HOUR }
    ];
    const s = QuestRules.standings(q, { questEvents }, T0 + 6 * HOUR);
    const minutes = Object.fromEntries(s.map(x => [x.key, Math.round(x.value)]));
    assert(minutes['team:red'] === 120 && minutes['team:blue'] === 180 && !('player:diana' in minutes), JSON.stringify(minutes));
});

test('Capture the flag: a capture before the start sets the starting holder', () => {
    const q = quest('capture_flag', { flags: [{ lat: 0, lng: 0, initialHolder: null }] });
    const questEvents = [{ questId: 'q1', flagIndex: 0, holderKey: 'team:blue', teamId: 'blue', userId: 'charlie', timestamp: T0 - HOUR }];
    const s = QuestRules.standings(q, { questEvents }, T0 + HOUR);
    assert(s.length === 1 && s[0].key === 'team:blue' && Math.round(s[0].value) === 60, JSON.stringify(s));
});

test('Capture the flag: captures change hands in the order the map did, at the time of each run', () => {
    // Blue's run (hour 3) was uploaded at once; red's earlier run (hour 1) only at hour 4, when it took
    // the flag from blue on the map. Red holds it from then, and its capture counts at hour 1's time.
    const q = { id: 'q1', metric: 'flagHold', participants: 'teams', map: { flags: [{ lat: 0, lng: 0, initialHolder: null }] },
        startsAt: T0, endsAt: T0 + 7 * 24 * HOUR };
    const questEvents = [
        { questId: 'q1', flagIndex: 0, holderKey: 'team:blue', teamId: 'blue', userId: 'charlie', timestamp: T0 + 3 * HOUR, processedAt: T0 + 3 * HOUR },
        { questId: 'q1', flagIndex: 0, holderKey: 'team:red', teamId: 'red', userId: 'alice', timestamp: T0 + HOUR, processedAt: T0 + 4 * HOUR }
    ];
    const held = QuestRules.standings({ ...q, metric: 'flagHeldAtEnd' }, { questEvents }, T0 + 6 * HOUR);
    assert(held.length === 1 && held[0].key === 'team:red', JSON.stringify(held));
    const minutes = Object.fromEntries(QuestRules.standings(q, { questEvents }, T0 + 6 * HOUR).map(x => [x.key, Math.round(x.value)]));
    assert(!minutes['team:blue'] && minutes['team:red'] === 180, JSON.stringify(minutes));
    const caps = QuestRules.standings({ ...q, metric: 'flagCaptures' }, { questEvents }, T0 + 6 * HOUR);
    assert(caps.find(r => r.key === 'team:red').value === 1 && caps.find(r => r.key === 'team:blue').value === 1, JSON.stringify(caps));
});

test('Capture the flag: a capture by a player who later withdrew stays in the flag\'s history', () => {
    const q = { id: 'q1', metric: 'flagCaptures', participants: 'teams', entry: { required: true }, goal: { kind: 'target', target: 1 },
        map: { flags: [{ lat: 0, lng: 0, initialHolder: 'team:blue' }] }, startsAt: T0, endsAt: T0 + 7 * 24 * HOUR };
    const entries = [
        { questId: 'q1', userId: 'alice', teamId: 'red', enteredAt: T0, status: 'active' },
        { questId: 'q1', userId: 'bob', teamId: 'red', enteredAt: T0, status: 'withdrawn', withdrawnAt: T0 + 3 * HOUR }
    ];
    const questEvents = [
        { questId: 'q1', flagIndex: 0, holderKey: 'team:red', teamId: 'red', userId: 'bob', timestamp: T0 + 2 * HOUR },
        { questId: 'q1', flagIndex: 0, holderKey: 'team:red', teamId: 'red', userId: 'alice', timestamp: T0 + 4 * HOUR }
    ];
    const [row] = QuestRules.standings(q, { questEvents, entries }, T0 + 5 * HOUR);
    assert(row.value === 1 && row.contributors.bob.value === 1 && !row.contributors.alice.value, JSON.stringify(row));   // alice's isn't a capture: red held it
});

test('Claim enclosing a flag records a capture for the credit team', () => {
    const flagAt = at(1, 1);
    const q = { ...quest('capture_flag'), startsAt: Date.now() - HOUR, endsAt: Date.now() + HOUR, flags: [{ lat: flagAt[0], lng: flagAt[1] }] };
    const hit = flagCaptures([q], rect(0, 0, 2, 2), 'alice', 'red');
    const miss = flagCaptures([q], rect(5, 5, 2, 2), 'alice', 'red');
    assert(hit.length === 1 && hit[0].holderKey === 'team:red', JSON.stringify(hit));
    assert(miss.length === 0, 'captured a flag outside the claim');
});

test('Flag holder is the territory containing it, counted for the team it was won for', () => {
    const flagAt = at(1, 1);
    const holder = flagHolder({ lat: flagAt[0], lng: flagAt[1] }, [{ ...territory('a1', 'alice', rect(0, 0, 2, 2)), teamId: 'red' }]);
    assert(holder && holder.key === 'team:red', JSON.stringify(holder && holder.key));
});

// --- GPX upload ---

const gpxFile = (segments, withTime = true, t0 = Date.UTC(2026, 9, 10, 9, 0, 0)) => {
    let t = t0;
    const segs = segments.map(seg => '<trkseg>' + seg.map(([lat, lng]) => {
        t += 10000;
        return `<trkpt lat="${lat}" lon="${lng}"><ele>20</ele>${withTime ? `<time>${new Date(t).toISOString()}</time>` : ''}</trkpt>`;
    }).join('') + '</trkseg>').join('');
    return `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="StravaGPX" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Morning Run</name>${segs}</trk></gpx>`;
};

test('GPX: reads points, times and name from a Strava-style file', () => {
    const g = GPX.parse(gpxFile([[[41.1, -73.9], [41.101, -73.9], [41.102, -73.901]]]));
    assert(g.name === 'Morning Run', g.name);
    assert(g.points.length === 3 && g.points[1][0] === 41.101, JSON.stringify(g.points));
    assert(g.times && g.times[1] - g.times[0] === 10000, JSON.stringify(g.times));
});

test('GPX: joins multiple track segments in order', () => {
    const g = GPX.parse(gpxFile([[[41.1, -73.9], [41.101, -73.9]], [[41.2, -73.9], [41.201, -73.9]]]));
    assert(g.points.length === 4 && g.points[2][0] === 41.2, JSON.stringify(g.points));
});

test('GPX: a file without timestamps has no times', () => {
    const g = GPX.parse(gpxFile([[[41.1, -73.9], [41.101, -73.9]]], false));
    assert(g.times === null, 'expected null times');
});

test('GPX: rejects files that are not GPX or have no track', () => {
    let threw = 0;
    try { GPX.parse('this is not xml <'); } catch (e) { threw++; }
    try { GPX.parse('<?xml version="1.0"?><gpx xmlns="http://www.topografix.com/GPX/1/1"></gpx>'); } catch (e) { threw++; }
    assert(threw === 2, `threw ${threw} of 2`);
});

test('GPX: a valid uploaded loop is accepted by the claim rules', () => {
    const { points, times } = squareAt(5);
    const xml = gpxFile([points.map(p => [p[0].toFixed(7), p[1].toFixed(7)])]);
    const g = GPX.parse(xml);
    const p = ConflictResolver.planClaim(g.points, [], 'alice', [], g.times);
    assert(p.valid && p.kind === 'loop', p.errors.join(', '));
});

test('Route stats: distance, duration, largest gap and end-to-start distance', () => {
    const points = [at(0, 0), at(1, 0), at(1, 1), at(0, 0.05)];
    const times = [0, 600e3, 1200e3, 1500e3];   // gaps of 10, 10 and 5 minutes
    const st = TerritoryLib.routeStats(points, times);
    near(st.distanceKm, 1 + 1 + Math.hypot(1, 0.95), 0.02, 'km');
    assert(st.durationS === 1500 && st.largestGapS === 600 && st.gapsOver60s === 3, JSON.stringify(st));
    near(st.endToStartM, 50, 1, 'end to start m');
});

// --- Quest engine (quest-engine.js) ---

const QWEEK = 7 * 24 * HOUR;
const qdef = (extra) => ({ id: 'q', startsAt: T0, endsAt: T0 + QWEEK, ...extra });
const act = (userId, teamId, km, hoursIn, extra = {}) => ({ userId, teamId, distanceKm: km, mode: 'gps', counted: true, timestamp: T0 + hoursIn * HOUR, ...extra });
const afterEnd = T0 + QWEEK + HOUR;

test('Quest A: player distance leaderboard awards place points, credited to the team at the time', () => {
    const records = { activities: [
        act('alice', 'red', 5, 1), act('bob', 'red', 3, 2), act('diana', null, 4, 3),
        act('charlie', 'blue', 8, 4, { mode: 'click' }),      // test mode: not counted by default
        act('charlie', 'blue', 2, 5)
    ] };
    const quest = qdef({ metric: 'distance', participants: 'players' });
    const st = QuestRules.standings(quest, records, afterEnd);
    assert(st.map(r => r.key).join() === 'player:alice,player:diana,player:bob,player:charlie', st.map(r => r.key).join());
    const totals = QuestRules.pointTotals(QuestRules.awards(quest, st, afterEnd));
    assert(totals.players.alice === 100 && totals.players.diana === 60 && totals.players.bob === 30, JSON.stringify(totals.players));
    assert(totals.teams.red === 130 && !totals.teams.blue, JSON.stringify(totals.teams));
    assert(QuestRules.awards(quest, st, T0 + HOUR * 10).length === 0, 'leaderboard points awarded before the end');
});

test('Quest B: team distance target: completion time, and points shared by contribution', () => {
    const records = { activities: [act('alice', 'red', 5, 1), act('bob', 'red', 3, 2), act('alice', 'red', 4, 6), act('cara', 'blue', 6, 3)] };
    const quest = qdef({ metric: 'distance', participants: 'teams', goal: { kind: 'target', target: 10 }, rewards: { completion: 60 } });
    const st = QuestRules.standings(quest, records, T0 + 10 * HOUR);
    const red = st.find(r => r.key === 'team:red');
    assert(red.completed && red.timeMs === 6 * HOUR && red.progress === 1, JSON.stringify(red));
    assert(!st.find(r => r.key === 'team:blue').completed, 'blue completed');
    const totals = QuestRules.pointTotals(QuestRules.awards(quest, st, T0 + 10 * HOUR));
    near(totals.players.alice, 60 * 9 / 12, 0.001, 'alice share');
    near(totals.players.bob, 60 * 3 / 12, 0.001, 'bob share');
    near(totals.teams.red, 60, 0.001, 'red total');
});

test('Quest C: race to 2 flag captures; re-enclosing your own flag does not count', () => {
    const cap = (userId, teamId, hoursIn) => ({ questId: 'q', flagIndex: 0, holderKey: `team:${teamId}`, userId, teamId, timestamp: T0 + hoursIn * HOUR });
    const records = { questEvents: [cap('alice', 'red', 1), cap('alice', 'red', 2), cap('cara', 'blue', 3), cap('bob', 'red', 4), cap('cara', 'blue', 5), cap('dan', 'blue', 6)] };
    const quest = qdef({ metric: 'flagCaptures', participants: 'teams', goal: { kind: 'race', target: 2 }, rewards: { places: [100, 50] }, map: { flags: [{ lat: 0, lng: 0 }] } });
    const st = QuestRules.standings(quest, records, T0 + 10 * HOUR);
    const red = st.find(r => r.key === 'team:red'), blue = st.find(r => r.key === 'team:blue');
    assert(red.value === 2 && red.timeMs === 4 * HOUR && red.rank === 1, JSON.stringify(red));
    assert(blue.value === 2 && blue.timeMs === 5 * HOUR && blue.rank === 2, JSON.stringify(blue));   // dan's capture came after blue already held it
    const totals = QuestRules.pointTotals(QuestRules.awards(quest, st, T0 + 10 * HOUR));
    assert(totals.teams.red === 100 && totals.teams.blue === 50, JSON.stringify(totals.teams));
});

test('Quest D: GPS markers in order vs any order, timed from each player\'s own start', () => {
    const hit = (i, minutes) => ({ questId: 'q', kind: 'marker', markerIndex: i, userId: 'alice', teamId: 'red', timestamp: T0 + 5 * HOUR + minutes * 60e3 });
    const records = { questEvents: [hit(0, 0), hit(2, 10), hit(1, 20), hit(2, 30)] };
    const markers = [{ lat: 0, lng: 0 }, { lat: 0, lng: 0.01 }, { lat: 0, lng: 0.02 }];
    const base = { metric: 'markers', participants: 'players', goal: { kind: 'race', target: 'all', clock: 'personal' }, map: { markers } };
    const inOrder = QuestRules.standings(qdef({ ...base, rules: { markerOrder: 'sequential' } }), records, afterEnd)[0];
    const anyOrder = QuestRules.standings(qdef(base), records, afterEnd)[0];
    assert(inOrder.completed && inOrder.timeMs === 30 * 60e3, JSON.stringify(inOrder));
    assert(anyOrder.completed && anyOrder.timeMs === 20 * 60e3, JSON.stringify(anyOrder));
});

test('Quest E: marker detection from a route (within the marker radius only)', () => {
    const route = walk([0, 0], [1, 0], [2, 0]);
    const times = [1, 2, 3];
    const near1 = at(1, 0.02);      // 20 m off the route
    const far = at(2, 0.1);         // 100 m off the route
    const quest = qdef({ metric: 'markers', map: { markers: [{ lat: near1[0], lng: near1[1], radiusM: 30 }, { lat: far[0], lng: far[1], radiusM: 30 }] } });
    const hits = QuestRules.markerHits(quest, route, times, 'alice', 'red');
    assert(hits.length === 1 && hits[0].markerIndex === 0 && hits[0].timestamp === 2 && hits[0].kind === 'marker', JSON.stringify(hits));
});

test('Quest E: every separate pass of a marker is a hit, so markers in order can use any of them', () => {
    // The walk goes 0 → 2 → 0 → 2 km east. The quest's first marker is at 2 km and its second at
    // 1 km, so the route passes second, first, second, second, first
    const route = [...walk([0, 0], [2, 0]), ...walk([2, 0], [0, 0]).slice(1), ...walk([0, 0], [2, 0]).slice(1)];
    const times = route.map((p, i) => T0 + i * 60000);
    const m = ([x, y]) => ({ lat: at(x, y)[0], lng: at(x, y)[1], radiusM: 30 });
    const quest = qdef({ metric: 'markers', participants: 'teams', goal: { kind: 'target', target: 'all' },
        map: { markers: [m([2, 0]), m([1, 0])] }, rules: { markerOrder: 'sequential' } });   // first 2 km, then 1 km
    const hits = QuestRules.markerHits(quest, route, times, 'alice', 'red');
    assert(hits.map(h => h.markerIndex).join() === '1,0,1,1,0', hits.map(h => h.markerIndex).join());
    assert(hits.every((h, i) => !i || h.timestamp >= hits[i - 1].timestamp), 'hits in route order');
    const [row] = QuestRules.standings(quest, { questEvents: hits }, afterEnd);
    assert(row.completed && row.value === 2, JSON.stringify(row));   // the first 2 km pass, then the later 1 km pass

    // Across activities too: a teammate's later pass of marker 1 completes the order
    const split = [hits[1], { ...hits[0], userId: 'bob', timestamp: hits[1].timestamp + 1 }];
    const [team] = QuestRules.standings(quest, { questEvents: split }, afterEnd);
    assert(team.completed, JSON.stringify(team));
    // In any order, each marker still counts once
    const [any] = QuestRules.standings({ ...quest, rules: {} }, { questEvents: hits }, afterEnd);
    assert(any.value === 2, JSON.stringify(any));
});

test('Quest F: area held, counting only land inside the quest area', () => {
    const territories = [{ userId: 'alice', teamId: 'red', feature: rect(0, 0, 2, 2) }, { userId: 'cara', teamId: 'blue', feature: rect(5, 5, 1.2, 1.2) }];
    const questArea = rect(1, -1, 3, 4);   // covers the east half of alice's land, none of cara's
    const st = QuestRules.standings(qdef({ metric: 'areaHeld', participants: 'teams', map: { area: questArea } }), { territories }, T0 + HOUR);
    assert(st.length === 1 && st[0].key === 'team:red', JSON.stringify(st.map(r => r.key)));
    near(st[0].value, TerritoryLib.areaKm2(rect(0, 0, 2, 2)) / 2, 0.08, 'km² inside the area');
});

test('Quest G: quest rules filter what counts (modes, speed, minimum distance; test-mode gains)', () => {
    const records = {
        activities: [
            act('alice', 'red', 5, 1, { maxSpeedMph: 20 }),         // too fast for this quest
            act('alice', 'red', 0.5, 2),                            // too short
            act('alice', 'red', 4, 3, { maxSpeedMph: 8 }),
            act('alice', 'red', 1.5, 4, { mode: 'click', territoryId: 'tc' })
        ],
        ledger: [
            { userId: 'alice', teamId: 'red', delta: 2, reason: 'gain', territoryId: 'tc', timestamp: T0 + 4 * HOUR },
            { userId: 'alice', teamId: 'red', delta: -0.5, reason: 'loss', territoryId: 'old', timestamp: T0 + 5 * HOUR }
        ]
    };
    const dist = QuestRules.standings(qdef({ metric: 'distance', rules: { maxSpeedMph: 15, minActivityKm: 1 } }), records, afterEnd);
    assert(dist[0].value === 4, `distance ${dist[0].value}`);
    const gained = QuestRules.standings(qdef({ metric: 'areaGained' }), records, afterEnd);
    assert(gained[0].value === -0.5, `area gained ${gained[0].value} (test-mode gain should not count)`);
    const withTest = QuestRules.standings(qdef({ metric: 'areaGained', rules: { modes: ['gps', 'gpx', 'click'] } }), records, afterEnd);
    assert(withTest[0].value === 1.5, `with test mode ${withTest[0].value}`);
});

test('Quest H: flag hold time, completing part-way through a hold', () => {
    const records = { questEvents: [{ questId: 'q', flagIndex: 0, holderKey: 'team:blue', userId: 'cara', teamId: 'blue', timestamp: T0 + 2 * HOUR }] };
    const quest = qdef({ metric: 'flagHold', participants: 'teams', goal: { kind: 'target', target: 90 }, map: { flags: [{ lat: 0, lng: 0, initialHolder: 'team:red' }] } });
    const st = QuestRules.standings(quest, records, T0 + 3 * HOUR);
    const red = st.find(r => r.key === 'team:red'), blue = st.find(r => r.key === 'team:blue');
    assert(Math.round(red.value) === 120 && red.completed && red.timeMs === 90 * 60e3, JSON.stringify(red));
    assert(Math.round(blue.value) === 60 && !blue.completed, JSON.stringify(blue));
});

test('Quest I: old fixed-type quests are read as the matching metric (territory ones via the plugin)', () => {
    const ledger = [
        { teamId: 'red', userId: 'alice', delta: 3, timestamp: T0 + HOUR },
        { teamId: 'blue', userId: 'charlie', delta: 4, timestamp: T0 + 3 * HOUR },
        { teamId: 'red', userId: 'bob', delta: 2, timestamp: T0 + 2 * HOUR }
    ];
    const activities = [act('alice', 'red', 5, 1), act('alice', 'red', 3, 2, { mode: 'click' })];
    const expected = {
        team_territory: [{ ledger }, 'team:red=5,team:blue=4'],
        player_territory: [{ ledger }, 'player:charlie=4,player:alice=3,player:bob=2'],
        player_distance: [{ activities }, 'player:alice=8']   // includeTestMode counts the click activity
    };
    for (const [type, [records, want]] of Object.entries(expected)) {
        const got = QuestRules.standings(quest(type), records, T0 + 5 * HOUR).map(r => `${r.key}=${r.value}`).join();
        assert(got === want, `${type}: expected ${want}, got ${got}`);
    }
    assert(QuestRules.normalize(quest('capture_flag')).metric === 'flagHold', 'capture_flag should be a flag hold quest');
});

test('Quest I2: a quest in miles shows distances, areas and speeds in miles only; stored values stay km/mph', () => {
    const miles = qdef({ metric: 'distance', units: 'mi', goal: { kind: 'target', target: 8.04672 }, rules: { maxSpeedMph: 12, minActivityKm: 1.609344 } });
    assert(QuestRules.formatValue(miles, 1.609344) === '1.00 mi', QuestRules.formatValue(miles, 1.609344));
    assert(QuestRules.describeGoal(miles) === 'Players: reach 5.00 mi', QuestRules.describeGoal(miles));
    const chips = QuestRules.ruleChips(miles).join(' | ');
    assert(chips.includes('Max 12 mph') && chips.includes('Activities of 1 mi+') && !/km/.test(chips), chips);
    const metric = qdef({ metric: 'distance', rules: { maxSpeedMph: 12 } });
    const kmChips = QuestRules.ruleChips(metric).join(' | ');
    assert(kmChips.includes('Max 19.3 km/h') && !/mph/.test(kmChips), kmChips);
    const area = qdef({ metric: 'areaGained', units: 'mi' });
    assert(QuestRules.formatValue(area, 2.589988110336) === '1.00 mi²', QuestRules.formatValue(area, 2.589988110336));
    assert(QuestRules.fromUnits('mi', 'distance', 5).toFixed(3) === '8.047', 'miles to km');
    assert(QuestRules.normalize({ metric: 'distance' }).units === 'km', 'quests default to km');
});

test('Quest J: entry quests count only entrants, from when they entered; idle entrants still appear', () => {
    const records = {
        activities: [act('alice', 'red', 5, 1), act('alice', 'red', 4, 6), act('bob', 'red', 9, 2)],
        entries: [
            { questId: 'q', userId: 'alice', teamId: 'red', enteredAt: T0 + 3 * HOUR },
            { questId: 'q', userId: 'cara', teamId: 'blue', enteredAt: T0 + HOUR },
            { questId: 'q', userId: 'dan', teamId: 'blue', enteredAt: T0 + HOUR, status: 'withdrawn' }
        ]
    };
    const st = QuestRules.standings(qdef({ metric: 'distance', entry: { required: true } }), records, afterEnd);
    const keys = Object.fromEntries(st.map(r => [r.key, r.value]));
    assert(keys['player:alice'] === 4, 'alice: only distance after entering should count');
    assert(keys['player:cara'] === 0, 'cara entered but did nothing: should appear with 0');
    assert(!('player:bob' in keys) && !('player:dan' in keys), 'non-entrant or withdrawn player counted');
});

test('Quest K: entry fees are ignored while payments are off; unpaid entries drop out when on', () => {
    const quest = qdef({ metric: 'distance', entry: { required: true, fee: { amount: 5, currency: 'USD' } } });
    const records = {
        activities: [act('alice', 'red', 5, 2), act('cara', 'blue', 6, 2)],
        entries: [
            { questId: 'q', userId: 'alice', teamId: 'red', enteredAt: T0, payment: { status: 'paid' } },
            { questId: 'q', userId: 'cara', teamId: 'blue', enteredAt: T0 }
        ]
    };
    assert(!QuestRules.paymentRequired(quest), 'payment required with payments off');
    const testing = QuestRules.standings(quest, records, afterEnd);
    assert(testing.length === 2, `testing: ${testing.length} entrants counted`);
    const live = QuestRules.standings(quest, records, afterEnd, { paymentsEnabled: true });
    assert(live.length === 1 && live[0].key === 'player:alice', `payments on: ${live.map(r => r.key)}`);
});

test('Quest L: outcomes (won / completed / failed) for target, race and leaderboard quests', () => {
    const records = { activities: [act('alice', 'red', 12, 1), act('bob', 'red', 11, 2), act('cara', 'blue', 4, 3), act('dan', null, 2, 4)] };
    const outcomeOf = (goal, places, at) => {
        const q = qdef({ metric: 'distance', goal, rewards: { places } });
        return Object.fromEntries(QuestRules.outcomes(q, QuestRules.standings(q, records, at), at).map(o => [o.key.slice(7), o.outcome]));
    };
    const target = outcomeOf({ kind: 'target', target: 10 }, [], afterEnd);
    assert(target.alice === 'won' && target.bob === 'won' && target.cara === 'failed', JSON.stringify(target));
    const race = outcomeOf({ kind: 'race', target: 10 }, [100], afterEnd);
    assert(race.alice === 'won' && race.bob === 'completed' && race.cara === 'failed', JSON.stringify(race));
    const board = outcomeOf({ kind: 'leaderboard' }, [100, 60], afterEnd);
    assert(board.alice === 'won' && board.bob === 'completed' && board.cara === 'failed' && board.dan === 'failed', JSON.stringify(board));
    const midRace = outcomeOf({ kind: 'race', target: 10 }, [100], T0 + 5 * HOUR);
    assert(midRace.alice === 'won' && !midRace.cara, 'failures counted before the quest ended');
});

test('Quest M: won/failed totals: a team quest counts for the team and each member who took part', () => {
    const teamQuest = qdef({ id: 't', metric: 'distance', participants: 'teams', goal: { kind: 'target', target: 10 } });
    const records = { activities: [act('alice', 'red', 6, 1), act('bob', 'red', 5, 2), act('cara', 'blue', 3, 3)] };
    const teamOutcomes = QuestRules.outcomes(teamQuest, QuestRules.standings(teamQuest, records, afterEnd), afterEnd);
    const soloQuest = qdef({ id: 's', metric: 'distance', goal: { kind: 'target', target: 6 } });
    const soloOutcomes = QuestRules.outcomes(soloQuest, QuestRules.standings(soloQuest, records, afterEnd), afterEnd);
    const totals = QuestRules.outcomeTotals([teamOutcomes, soloOutcomes]);
    assert(totals.teams.red.won === 2 && totals.teams.blue.failed === 2, JSON.stringify(totals.teams));
    assert(totals.players.alice.won === 2 && totals.players.bob.won === 1 && totals.players.bob.failed === 1, JSON.stringify(totals.players));
    assert(totals.players.cara.failed === 2, JSON.stringify(totals.players.cara));
});

test('Quest N: settle gives stable IDs and keeps places and failures until the grace period after the end', () => {
    const quest = qdef({ metric: 'distance', goal: { kind: 'leaderboard' }, rewards: { places: [100] } });
    const records = { activities: [act('alice', 'red', 5, 1), act('bob', 'red', 3, 2)] };
    const justEnded = QuestRules.settle(quest, records, T0 + QWEEK + 60e3);
    assert(!justEnded.finalize && justEnded.awards.length === 0 && justEnded.outcomes.length === 0, 'decided before the grace period');
    const final1 = QuestRules.settle(quest, records, T0 + QWEEK + QUEST_SETTLE_GRACE_MS + 60e3);
    const final2 = QuestRules.settle(quest, records, T0 + QWEEK + QUEST_SETTLE_GRACE_MS + 120e3);
    assert(final1.finalize && final1.awards.length === 1 && final1.outcomes.length === 2, JSON.stringify([final1.awards.length, final1.outcomes.length]));
    assert(final1.awards[0].id === final2.awards[0].id && final1.outcomes[1].id === final2.outcomes[1].id, 'IDs changed between runs');
    assert(final1.awards.every(a => !a.id.includes('/')), 'IDs must be valid document IDs');
});

test('Quest O: flag captures from a claim, for new and original flag quests', () => {
    const flagAt = at(1, 1);
    const live = { startsAt: Date.now() - HOUR, endsAt: Date.now() + HOUR };
    const quests = [
        { id: 'new', metric: 'flagCaptures', participants: 'teams', ...live, map: { flags: [{ lat: flagAt[0], lng: flagAt[1] }] } },
        { id: 'old', type: 'capture_flag', ...live, flags: [{ lat: flagAt[0], lng: flagAt[1] }] },
        { id: 'over', metric: 'flagHold', startsAt: Date.now() - 3 * HOUR, endsAt: Date.now() - HOUR, map: { flags: [{ lat: flagAt[0], lng: flagAt[1] }] } }
    ];
    const caps = flagCaptures(quests, rect(0, 0, 2, 2), 'alice', 'red');
    assert(caps.map(c => c.questId).join() === 'new,old' && caps.every(c => c.holderKey === 'team:red'), JSON.stringify(caps));
});

test('Quest P: wording for cards and the builder (goal, units, progress, rule chips)', () => {
    const course = qdef({ metric: 'markers', participants: 'players', goal: { kind: 'race', target: 'all', clock: 'personal' }, rules: { markerOrder: 'sequential', modes: ['gps', 'click'] },
        map: { markers: [{ lat: 0, lng: 0 }, { lat: 0, lng: 0.01 }] }, rewards: { places: [100, 60], completion: 20 }, entry: { required: true, fee: { amount: 5, currency: 'USD' } } });
    assert(QuestRules.describeGoal(course) === 'Players: race to all 2 markers, timed from your first activity', QuestRules.describeGoal(course));
    const chips = QuestRules.ruleChips(course).join(' | ');
    assert(chips === 'Counts: live GPS, test mode | Markers in order | Entry 5 USD (free while testing) | 🏅 100 / 60 pts | +20 pts for completing', chips);
    assert(QuestRules.ruleChips(course, { paymentsEnabled: true }).includes('Entry 5 USD'), 'fee note with payments on');
    assert(QuestRules.progressText(course, 1, 2) === '1 of 2 markers', QuestRules.progressText(course, 1, 2));
    const team = qdef({ metric: 'distance', participants: 'teams', goal: { kind: 'target', target: 15 } });
    assert(QuestRules.describeGoal(team) === 'Teams: reach 15.00 km' && QuestRules.formatValue(team, 4.2) === '4.20 km', QuestRules.describeGoal(team));
    const hold = qdef({ metric: 'flagHold', map: { flags: [{ lat: 0, lng: 0 }] } });
    assert(QuestRules.formatValue(hold, 65) === '1h 5m' && QuestRules.ruleChips(hold).every(c => !c.startsWith('Counts')), 'flag quests have no activity rules');
});

test('Quest Q: builder validation explains what is missing', () => {
    const problems = QuestRules.validate({ metric: 'markers', goal: { kind: 'race', target: 'all' }, startsAt: T0, endsAt: T0 - 1 });
    assert(problems.includes('Give the quest a title') && problems.includes('The end must be after the start') && problems.includes('Place at least one marker on the map'), problems.join('; '));
    assert(!problems.includes('Set a target greater than zero'), 'target complaint for an all-markers race');
    assert(QuestRules.validate(qdef({ title: 'x', metric: 'flagCaptures', goal: { kind: 'race', target: 3 } })).includes('Place at least one flag on the map'), 'flags');
    assert(QuestRules.validate(qdef({ title: 'x', metric: 'distance', goal: { kind: 'target' } })).includes('Set a target greater than zero'), 'target');
    assert(QuestRules.validate(qdef({ title: 'x', metric: 'distance', rules: { modes: [] } })).includes('Choose at least one kind of activity that counts'), 'modes');
    assert(QuestRules.validate(qdef({ title: 'Fine', metric: 'distance' })).length === 0, 'valid quest flagged');
});

// --- Server claim engine (runs in Cloud Functions; tested here without a database) ---

const T_START = Date.now() - 3 * HOUR;
const sessionOf = (mode, points, times, extra = {}) => ({
    sessionId: 's1', userId: 'alice', userName: 'Alice', mode, points, times,
    startedAt: times ? times[0] : T_START, finishedAt: times ? times[times.length - 1] : T_START + HOUR, ...extra
});
const timedSquare = (kmh, x0 = 0) => {
    const { points, times } = timedPath([x0, 0], [[x0 + 1.2, 0, kmh], [x0 + 1.2, 1.2, kmh], [x0, 1.2, kmh], [x0, 0, kmh]]);
    return { points, times: times.map(t => t + T_START) };
};
const engine = (activity, territories = [], players = { alice: { name: 'Alice', teamId: 'red' } }, extra = {}) =>
    ClaimEngine.evaluate({ activity, territories, players, quests: [], questHooks: territoryQuestHooks, newTerritoryId: 'new1', now: Date.now(), ...extra });

test('Server: a valid GPS loop produces the territory, ledger, team score, activity and audit event', () => {
    const { points, times } = timedSquare(5);
    const { outcome, writes } = engine(sessionOf('gps', points, times));
    assert(outcome.result === 'claimed' && outcome.territoryId === 'new1', outcome.reason);
    assert(writes.territory && writes.territory.data.userId === 'alice' && writes.territory.data.teamId === 'red', 'territory');
    assert(writes.ledger.length === 1 && writes.ledger[0].territoryId === 'new1', 'ledger');
    assert(writes.teamScores.length === 1 && writes.teamScores[0].teamId === 'red', 'team score');
    assert(writes.activity.counted && writes.activity.outcome === 'claimed' && writes.activity.territoryId === 'new1', 'activity');
    assert(writes.claimRecord && writes.claimRecord.sessionId === 's1' && writes.claimRecord.territoryId === 'new1', 'claim record');
    assert(writes.event.type === 'activity_finish' && writes.event.route, 'event');
});

test('Server: what every player can read holds IDs and scores only: times, devices and sessions go in the claim record', () => {
    const { points, times } = timedSquare(5);
    const { writes } = engine(sessionOf('gps', points, times, { deviceId: 'd1', signature: 'verified' }));
    for (const field of ['userName', 'startTime', 'sessionId', 'deviceId', 'signature', 'createdAt', 'mode']) {
        assert(!(field in writes.territory.data), `territory has ${field}`);
    }
    for (const field of ['userName', 'startTime', 'durationS', 'sessionId', 'deviceId', 'signature']) {
        assert(!(field in writes.activity), `activity has ${field}`);
    }
    assert(writes.claimRecord.deviceId === 'd1' && writes.claimRecord.signature === 'verified' && writes.claimRecord.startedAt === times[0], 'claim record');
});

test('Server: land inside a privacy zone counts for the player and team but is never put on the map', () => {
    const { points, times } = timedSquare(5);
    const corner = at(0, 0);
    const zone = { lat: corner[0], lng: corner[1], radiusM: 300 };
    const { outcome, writes } = engine(sessionOf('gps', points, times), [], undefined, { privateZones: [zone] });
    assert(outcome.result === 'claimed' && outcome.privateArea > 0.05 && outcome.reason.includes('privacy zone'), outcome.reason);
    const covers = feature => turf.booleanPointInPolygon(turf.point([at(0.05, 0.05)[1], at(0.05, 0.05)[0]]), feature);
    assert(!covers(writes.territory.data.geometry ? TerritoryLib.deserializeTerritory(writes.territory.data) : null), 'zone ground is on the map');
    assert(covers(TerritoryLib.deserializeTerritory(writes.privateLand.data)), 'zone ground not kept as private land');
    assert(writes.playerTotals.alice.privateLandKm2 === outcome.privateArea, 'player total');
    assert(writes.ledger.some(e => e.reason === 'private_gain' && e.teamId === 'red') && writes.teamScores.some(t => t.teamId === 'red' && t.delta === outcome.privateArea), 'team score');

    // The same ground again isn't counted twice
    const again = engine(sessionOf('gps', points, times), [], undefined, { privateZones: [zone], privateLand: [TerritoryLib.deserializeTerritory(writes.privateLand.data)] });
    assert(!again.writes.privateLand, 'private land counted twice');
});

test('Server: a loop wholly inside a privacy zone is claimed as private land only', () => {
    // A 0.6 km square (a 3 km minimum would refuse it, so the test lowers it) inside one 500 m zone
    const small = timedPath([0, 0], [[0.6, 0, 5], [0.6, 0.6, 5], [0, 0.6, 5], [0, 0, 5]]);
    const c = at(0.3, 0.3);
    const saved = RULES.MIN_PERIMETER_KM;
    RULES.MIN_PERIMETER_KM = 2;
    try {
        const { outcome, writes } = engine(sessionOf('gps', small.points, small.times.map(t => t + T_START)), [], undefined, { privateZones: [{ lat: c[0], lng: c[1], radiusM: 500 }] });
        assert(outcome.result === 'claimed' && outcome.claimType === 'private' && !writes.territory && writes.privateLand, outcome.reason);
        assert(writes.claimRecord.type === 'private' && writes.claimRecord.territoryId === null, 'claim record');
    } finally {
        RULES.MIN_PERIMETER_KM = saved;
    }
});

test('Server: a breakthrough clips the opponent and logs the conflict', () => {
    const { points, times } = timedSquare(5);
    const bob = { id: 'b1', userId: 'bob', userName: 'Bob', teamId: 'blue', feature: rect(0.6, 0.3, 2, 0.6) };
    const { outcome, writes } = engine(sessionOf('gps', points, times), [bob], { alice: { teamId: 'red' }, bob: { teamId: 'blue' } });
    assert(outcome.result === 'claimed' && outcome.claimType === 'breakthrough', outcome.reason);
    assert(writes.updateTerritories.length + writes.deleteTerritoryIds.length === 1, 'bob not changed');
    assert(writes.conflict && writes.conflict.actions[0].from === 'bob', 'conflict');
    assert(writes.teamScores.some(t => t.teamId === 'blue' && t.delta < 0), 'blue not debited');
});

test('Server: rejected and too-fast activities write no territory; too-fast distance does not count', () => {
    const open = engine(sessionOf('gps', walk([0, 0], [1, 0], [1, 1]), [T_START, T_START + 600e3, T_START + 1200e3]));
    assert(open.outcome.result === 'rejected' && !open.writes.territory && open.writes.activity.counted, open.outcome.reason);
    const { points, times } = timedSquare(64);
    const fast = engine(sessionOf('gps', points, times));
    assert(fast.outcome.result === 'too_fast' && !fast.writes.territory && !fast.writes.activity.counted, fast.outcome.reason);
});

test('Server: an activity over 8 hours is void', () => {
    const { points, times } = timedSquare(5);
    const r = engine(sessionOf('gps', points, times, { startedAt: times[0] - 9 * HOUR }));
    assert(r.outcome.result === 'expired' && !r.writes.territory && !r.writes.activity.counted, r.outcome.reason);
});

test('Server: GPX uploads are refused when duplicate or older than 48 hours', () => {
    const { points, times } = timedSquare(5);
    const gpx = { name: 'Run', fileName: 'run.gpx', trackId: 'x' };
    const dup = engine(sessionOf('gpx', points, times, { gpx }), [], undefined, { duplicateGpx: true });
    assert(dup.outcome.result === 'rejected' && dup.outcome.reason.includes('already been uploaded'), dup.outcome.reason);
    const old = times.map(t => t - 72 * HOUR);
    const stale = engine(sessionOf('gpx', points, old, { gpx }));
    assert(stale.outcome.result === 'rejected' && stale.outcome.reason.includes('48 hours'), stale.outcome.reason);
    const ok = engine(sessionOf('gpx', points, times, { gpx }));
    assert(ok.outcome.result === 'claimed' && ok.writes.activity.gpxTrackId === 'x', ok.outcome.reason);
});

test('Server: click (test) mode skips the speed check', () => {
    const { points } = timedSquare(64);
    const r = engine(sessionOf('click', points, null));
    assert(r.outcome.result === 'claimed', r.outcome.reason);
});

test('Server: an activity with no route is rejected without an activity record', () => {
    const r = engine(sessionOf('gps', [], [], { startedAt: T_START, finishedAt: T_START + 60000 }));
    assert(r.outcome.result === 'rejected' && !r.writes.activity && r.writes.event, r.outcome.reason);
});

test('Server: activities record the GPS markers they reach, per the quest\'s rules', () => {
    const { points, times } = timedSquare(5);
    const corner = points[Math.floor(points.length / 4)];
    const liveWindow = { startsAt: times[0] - HOUR, endsAt: times[times.length - 1] + HOUR };
    const quests = [
        { id: 'm1', metric: 'markers', ...liveWindow, map: { markers: [{ lat: corner[0], lng: corner[1], radiusM: 25 }, { lat: 0, lng: 0 }] } },
        { id: 'm2', metric: 'markers', ...liveWindow, rules: { modes: ['gpx'] }, map: { markers: [{ lat: corner[0], lng: corner[1] }] } }
    ];
    const { outcome, writes } = engine(sessionOf('gps', points, times), [], undefined, { quests });
    const hits = writes.questEvents.filter(e => e.kind === 'marker');
    assert(hits.length === 1 && hits[0].questId === 'm1' && hits[0].markerIndex === 0 && hits[0].teamId === 'red', JSON.stringify(hits));
    assert(outcome.markersReached === 1, `markersReached ${outcome.markersReached}`);
});

// --- Scoring ---

test('Leaderboard sums by player ID, not name', () => {
    const rows = [
        { id: '1', userId: 'u1', userName: 'Jason', area: 2 },
        { id: '2', userId: 'u2', userName: 'Jason', area: 3 },
        { id: '3', userId: 'u1', userName: 'Jason', area: 1 }
    ];
    const board = landLeaderboard(rows);
    assert(board.length === 2, `expected 2 players, got ${board.length}`);
    assert(board[0].playerId === 'u1' && board[0].total === 3, 'wrong totals');
});

test('A category can have its own minimum loop', () => {
    const cats = activityCategories({ categories: [
        { id: 'walk', label: 'Walk', maxSpeedMph: 8, minLoopKm: 1 },
        { id: 'run', label: 'Run', maxSpeedMph: 15, minLoopKm: null },
        { id: 'swim', label: 'Swim', maxSpeedMph: 5, minLoopKm: -2 }
    ] });
    assert(minLoopKmOf(categoryOf('walk', cats)) === 1, 'walk has its own');
    assert(minLoopKmOf(categoryOf('run', cats)) === RULES.MIN_PERIMETER_KM, 'empty uses the game minimum');
    assert(minLoopKmOf(categoryOf('swim', cats)) === RULES.MIN_PERIMETER_KM, 'a bad value uses the game minimum');
    assert(minLoopKmOf(categoryOf('walk')) === RULES.MIN_PERIMETER_KM, 'defaults use the game minimum');
    const side = 0.5;   // km: 2 km around
    const route = [at(0, 0), at(side, 0), at(side, side), at(0, side), at(0, 0)];
    assert(ConflictResolver.planClaim(route, [], 'alice').valid === false, 'too short at the game minimum');
    const short = ConflictResolver.planClaim(route, [], 'alice', [], null, { minLoopKm: 1 });
    assert(short.valid, short.errors && short.errors.join());
    assert(ConflictResolver.planClaim(route, [], 'alice', [], null, { minLoopKm: 5 }).errors[0].includes('minimum 5 km'), 'says the minimum');
});
