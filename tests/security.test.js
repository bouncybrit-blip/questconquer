// Security tests: the PII vault, the server-written hash-chained audit log, encrypted identity
// data, passkey step-up and personal-data reveals. Run with `npm test`.

import { describe, test, expect, beforeAll } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault, createChangeIntents, INTENT_TTL_MS } from '@questconquer/platform/server';
import { verifyChain } from '@questconquer/platform';
import { startSegment } from '@questconquer/platform/client';
import { createFakeFirestore } from './support/fake-firestore.js';
import { fakeWebauthn, ORIGIN } from './support/fake-webauthn.js';

const quiet = { info() {}, warn() {}, error() {} };
const AUTH_TIME = Date.now() - 60e3;   // when the test accounts signed in

function world() {
  const fake = createFakeFirestore();
  const files = {};
  const bucket = { file: name => ({ save: async (text) => { files[name] = text; } }) };
  const vault = createLocalVault();
  const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault, bucket, webauthn: fakeWebauthn });
  const ctx = (uid, extra = {}) => ({
    uid, signInProvider: 'google.com', ip: '198.51.100.23', userAgent: 'Mozilla/5.0 (Test)', origin: ORIGIN,
    token: { email: `${uid}@example.com`, emailVerified: true, name: `${uid[0].toUpperCase()}${uid.slice(1)} Realname`, authTime: AUTH_TIME },
    ...extra
  });
  return {
    ...fake, ...server, vault, files, ctx,
    identityOp: (uid, op, payload = {}, extra) => server.identity.api.handle(op, payload, ctx(uid, extra)),
    auditOp: (uid, op, payload = {}, extra) => server.audit.api.handle(op, payload, ctx(uid, extra)),
    reveal: (uid, payload, extra) => server.audit.piiApi.handle('reveal', payload, ctx(uid, extra)),
    // As if the organiser had just confirmed with their passkey (stepUp 'organiser')
    organiserSession: uid => fake.write(`organiserSessions/${uid}`, { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME }),
    events: () => fake.docs('events')
  };
}

const errorOf = promise => promise.then(() => null, error => error);

describe('the PII vault', () => {
  test('seals and opens; the ciphertext is bound to its record; an encrypt-only account cannot open', async () => {
    const vault = createLocalVault();
    const envelope = await vault.seal({ email: 'a@example.com' }, 'events/1');
    expect(JSON.stringify(envelope)).not.toContain('a@example.com');
    expect(await vault.open(envelope, 'events/1')).toEqual({ email: 'a@example.com' });
    await expect(vault.open(envelope, 'events/2')).rejects.toThrow();
    const tampered = { ...envelope, ct: Buffer.from('x').toString('base64') + envelope.ct.slice(4) };
    await expect(vault.open(tampered, 'events/1')).rejects.toThrow();
    const encryptOnly = createLocalVault({ canOpen: false });
    await expect(encryptOnly.open(await encryptOnly.seal({ a: 1 }, 'x'), 'x')).rejects.toThrow(/PERMISSION_DENIED/);
  });
});

describe('phone logs', () => {
  const w = world();
  const open = (uid, payload) => w.audit.piiApi.handle('appLog.open', payload, w.ctx(uid));
  const entries = [['10:00:00.000 +812ms', 'log', null, '[startup] signed in: 812 ms'], ['10:05:00.000 +300000ms', 'trace', 'sess01', 'stop pressed']];

  beforeAll(() => {
    w.write('admins/olive', {});
    w.organiserSession('olive');
    w.write('players/olive', { name: 'Olive' });
    w.write('players/pat', { name: 'Pat' });
    w.write('stepUpGrants/grant-1', { uid: 'olive', purpose: 'pii', expiresAt: Date.now() + 5 * 60e3 });
  });

  test('sealed on the phone with the vault key, and kept sealed by the server', async () => {
    const writer = await startSegment(await w.auditOp('pat', 'client.key'), 'segment000001');
    writer.segment.batches.push({ ...(await writer.seal(entries)), n: entries.length });
    expect(JSON.stringify(writer.segment)).not.toContain('signed in');
    await w.auditOp('pat', 'client.report', { id: 'applog000001', type: 'app_log', details: { note: 'slow map', recorder: 'native', segments: [writer.segment] } });
    const event = w.events().find(e => e.type === 'app_log');
    expect(event).toMatchObject({ source: 'client', userId: 'pat', lines: 2, segments: 1 });
    expect(event.note).toBeUndefined();   // the player's note is sealed with their personal data
    expect(event.piiFields).toContain('playerNote');
    expect(event.logsHash).toMatch(/^[0-9a-f]{64}$/);
    expect(w.docs('appLogs')).toHaveLength(1);
    expect(JSON.stringify(w.docs('appLogs'))).not.toContain('stop pressed');
    // Plain lines aren't accepted
    const plain = await errorOf(w.auditOp('pat', 'client.report', { type: 'app_log', details: { segments: [{ lines: ['plain'] }] } }));
    expect(plain.code).toBe('invalid-argument');
  });

  test('organisers unlock phone logs once per organiser session; every opening is logged', async () => {
    const event = w.events().find(e => e.type === 'app_log');
    expect((await errorOf(open('pat', { eventId: event.id }))).code).toBe('permission-denied');
    expect((await errorOf(open('olive', { eventId: event.id }))).details).toEqual({ reason: 'unlock-required' });
    const forged = await errorOf(open('olive', { eventId: event.id, reason: 'Troubleshooting slow loading', grantId: 'made-up' }));
    expect(forged.details).toEqual({ reason: 'step-up-required' });

    const first = await open('olive', { eventId: event.id, reason: 'Troubleshooting slow loading', grantId: 'grant-1' });
    expect(first.segments[0].entries).toEqual(entries);
    expect(first.unlockedUntil).toBe(w.get('organiserSessions/olive').expiresAt);
    expect((await open('olive', { eventId: event.id })).segments[0].entries).toEqual(entries);   // no passkey this time
    expect(w.events().filter(e => e.type === 'app_logs_unlocked')).toHaveLength(1);
    expect(w.events().filter(e => e.type === 'pii_reveal' && e.eventId === event.id)).toHaveLength(2);

    // Once the unlock has run out, it's asked for again
    w.write('appLogUnlocks/olive', { ...w.get('appLogUnlocks/olive'), expiresAt: Date.now() - 1 });
    expect((await errorOf(open('olive', { eventId: event.id }))).details).toEqual({ reason: 'unlock-required' });
  });

  test('a deleted account\'s phone logs go with it', async () => {
    expect(await w.audit.forgetAppLogs('pat')).toBe(1);
    expect(w.docs('appLogs')).toHaveLength(0);
  });
});

describe('the audit log', () => {
  const w = world();

  beforeAll(() => {
    w.write('admins/olive', {});
    w.organiserSession('olive');
    w.write('players/olive', { name: 'Olive' });
    w.write('players/pat', { name: 'Pat' });
  });

  test('personal data in an event is sealed; the caller\'s IP and device are added and sealed', async () => {
    const id = await w.audit.log({ type: 'activity_finish', userId: 'pat', route: '[[1,2]]', device: 'iPhone', distanceKm: 3.2 }, w.ctx('pat'));
    const doc = w.get(`events/${id}`);
    expect(doc.route).toBeUndefined();
    expect(doc.device).toBeUndefined();
    expect(doc.distanceKm).toBe(3.2);
    expect(doc.piiFields).toEqual(['device', 'ip', 'route', 'userAgent']);
    expect(JSON.stringify(doc)).not.toMatch(/198\.51\.100\.23|iPhone|Mozilla/);
    expect(await w.audit.openPii(doc.pii, `events/${id}`)).toMatchObject({ route: '[[1,2]]', device: 'iPhone', ip: '198.51.100.23' });
    // Sealed with Pat's own key, which the vault holds sealed; the vault's key alone can't open it
    expect(doc.pii.kid).toBe('player:pat');
    await expect(w.vault.open(doc.pii, `events/${id}`)).rejects.toThrow();
    expect(w.get('auditKeys/pat').privateKey.kid).toBe('local');
    expect(doc.actor).toEqual({ uid: 'pat', provider: 'google.com' });
  });

  test('device reports are stamped by the server, cannot claim server fields, and are recorded once', async () => {
    await w.auditOp('pat', 'client.report', { id: 'abcdef123456', type: 'gpx_check', details: { verdict: 'ok', fileName: 'home-run.gpx', source: 'server', userId: 'olive' } });
    await w.auditOp('pat', 'client.report', { id: 'abcdef123456', type: 'gpx_check', details: { verdict: 'ok' } });
    const reports = w.events().filter(e => e.type === 'gpx_check');
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ userId: 'pat', source: 'client', verdict: 'ok' });
    expect(reports[0].userName).toBeUndefined();
    expect(reports[0].piiFields).toContain('userName');
    expect(reports[0].fileName).toBeUndefined();
    expect(reports[0].piiFields).toContain('fileName');
    expect((await errorOf(w.auditOp('pat', 'client.report', { type: 'Bad Type!' }))).code).toBe('invalid-argument');
  });

  test('the app\'s recording trace is accepted as a device report', async () => {
    await w.auditOp('pat', 'client.report', { id: 'trace0000001', type: 'recording_trace',
      details: { sessionId: 's1', outcome: 'finished', recorder: 'native', lines: ['10:00:00 started', '10:30:00 stop pressed'] } });
    expect(w.events().find(e => e.type === 'recording_trace')).toMatchObject({ source: 'client', userId: 'pat', recorder: 'native', lines: ['10:00:00 started', '10:30:00 stop pressed'] });
  });

  test('the native recorder\'s diagnostics reach the activity\'s audit event (20 keys at most, as the rules allow)', async () => {
    const now = Date.now();
    const diagnostics = {
      gpsFixes: 1900, gpsDiscardedInaccurate: 3, gpsDiscardedStill: 40, gpsWorstAccuracyM: 22, gpsErrors: 0, gpsLastError: null,
      backgroundCount: 1, backgroundS: 1800, gpsLowAccuracyUsed: 0, gpsWatchRestarts: 0, wakeLock: 'not needed',
      recorder: 'native', nativeFixes: 1905, nativeBackgroundFixes: 1850, appBackgrounds: 1, memoryWarnings: 0,
      maxBacklog: 1850, slowestBatchMs: 420, chunksUploaded: 38, appRestarts: 0
    };
    expect(Object.keys(diagnostics).length).toBeLessThanOrEqual(20);
    w.write('sessions/native1', { userId: 'pat', mode: 'gps', status: 'finished', startedAt: now - 600e3, finishedAt: now, diagnostics });
    w.write('sessions/native1/chunks/000000', { seq: 0, lat: [51.5, 51.501], lng: [0, 0.001], t: [now - 600e3, now] });
    await w.territory.processSession('native1');
    const event = w.events().find(e => e.sessionId === 'native1');
    expect(event).toMatchObject({ recorder: 'native', nativeFixes: 1905, nativeBackgroundFixes: 1850, maxBacklog: 1850, chunksUploaded: 38, appRestarts: 0 });
  });

  test('devices cannot report security events, so they cannot raise alerts', async () => {
    for (const type of ['pii_reveal', 'admin_granted', 'passkey_added', 'step_up_failed', 'activity_finish']) {
      expect((await errorOf(w.auditOp('pat', 'client.report', { type, details: { targetUserId: 'pat' } }))).code).toBe('invalid-argument');
    }
    expect(w.docs('alerts')).toHaveLength(0);
    // Even a server event built from data that claims otherwise is the server's, with the server's actor
    const id = await w.audit.log({ type: 'sign_in', userId: 'pat', source: 'client', actor: { uid: 'olive' }, sealed: true, hash: 'x' }, w.ctx('pat'));
    expect(w.get(`events/${id}`)).toMatchObject({ source: 'server', actor: { uid: 'pat' }, sealed: false });
    expect(w.get(`events/${id}`).hash).toBeUndefined();
  });

  test('a finished activity\'s GPS diagnostics cannot forge its audit event or raise alerts', async () => {
    const now = Date.now();
    w.write('sessions/forged', {
      userId: 'pat', userName: 'Olive', mode: 'gps', status: 'finished', startedAt: now - 600e3, finishedAt: now,
      diagnostics: {
        type: 'admin_granted', targetUserId: 'pat', userId: 'olive', actor: { uid: null, provider: 'server' },
        source: 'server', timestamp: 1, result: 'claimed', gpsFixes: 42, wakeLock: 'active', gpsErrors: 'lots'
      }
    });
    w.write('sessions/forged/chunks/000000', { seq: 0, lat: [51.5, 51.501], lng: [0, 0.001], t: [now - 600e3, now] });
    await w.territory.processSession('forged');
    const events = w.events().filter(e => e.sessionId === 'forged');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'activity_finish', userId: 'pat', source: 'server',
      actor: { uid: null, provider: 'server' }, gpsFixes: 42, wakeLock: 'active' });
    expect(await w.audit.openPii(events[0].pii, `events/${events[0].id}`)).toMatchObject({ userName: 'Pat' });
    expect(events[0].targetUserId).toBeUndefined();
    expect(events[0].gpsErrors).toBeUndefined();
    expect(events[0].timestamp).toBeGreaterThan(1);
    expect(events[0].result).not.toBe('claimed');
    expect(w.docs('alerts')).toHaveLength(0);
  });

  test('sealing chains every event; the chain verifies and the batch is copied to the locked bucket', async () => {
    const result = await w.audit.sealPending();
    expect(result.sealed).toBeGreaterThanOrEqual(2);
    const sealed = w.events();
    expect(sealed.every(e => e.sealed && e.hash && e.seq)).toBe(true);
    expect((await verifyChain(sealed)).ok).toBe(true);
    const copies = Object.entries(w.files);
    expect(copies).toHaveLength(1);
    expect(copies[0][1].trim().split('\n')).toHaveLength(sealed.length);
    expect(w.get('auditChain/head')).toMatchObject({ seq: sealed.length, exportedThrough: sealed.length });

    await w.audit.log({ type: 'sign_in', userId: 'pat' });
    await w.audit.sealPending();
    expect(Object.keys(w.files)).toHaveLength(2);   // only the new event is copied
    // The locked copy has each event's core only: never its readable details
    const copied = Object.values(w.files).join('\n').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    expect(copied.every(e => e.v === 2 && e.summary && e.detailHash)).toBe(true);
    expect(JSON.stringify(copied)).not.toMatch(/"verdict"|"distanceKm"/);
    expect((await verifyChain(w.events())).ok).toBe(true);
  });

  test('changing, removing or reordering a sealed event is detected', async () => {
    const all = w.events();
    const changed = all.map(e => (e.seq === 2 ? { ...e, verdict: 'fails_rules' } : e));
    expect((await verifyChain(changed)).problems[0]).toMatchObject({ seq: 2, problem: 'details were changed after sealing' });
    const resummed = all.map(e => (e.seq === 2 ? { ...e, summary: 'Something else' } : e));
    expect((await verifyChain(resummed)).problems[0]).toMatchObject({ seq: 2, problem: 'content was changed after sealing' });
    // Details can't be hidden by marking them removed while the core says otherwise
    const hidden = all.map(e => (e.seq === 2 ? { ...e, detailsRemovedAt: 1, pii: null } : e));
    expect((await verifyChain(hidden)).ok).toBe(false);
    const removed = all.filter(e => e.seq !== 2);
    expect((await verifyChain(removed)).problems.map(p => p.problem)).toContain('events 2–2 are missing');
    const swapped = all.map(e => (e.seq === 1 ? { ...e, pii: all.find(x => x.seq === 2).pii } : e));
    expect((await verifyChain(swapped)).ok).toBe(false);
  });

  test('only organisers read the log; personal data stays encrypted; every read is itself logged', async () => {
    expect((await errorOf(w.auditOp('pat', 'log.page'))).code).toBe('permission-denied');
    const page = await w.auditOp('olive', 'log.page', { limit: 50 });
    expect(page.events.length).toBeGreaterThan(0);
    expect(JSON.stringify(page.events)).not.toMatch(/198\.51\.100\.23|iPhone|home-run/);
    // What the page receives checks out against the chain (as the admin page does)
    expect((await verifyChain(JSON.parse(JSON.stringify(page.events)))).ok).toBe(true);
    expect(page.head.seq).toBeGreaterThan(0);
    expect(w.events().some(e => e.type === 'audit_view' && e.userId === 'olive')).toBe(true);
  });

  test('older events with personal data in the clear are encrypted when first sealed', async () => {
    const legacy = world();
    legacy.write('events/old1', { type: 'activity_finish', userId: 'pat', userName: 'Pat', route: '[[5,6]]', device: 'Pixel', timestamp: 1000 });
    legacy.write('events/old2', { type: 'quest_publish', userId: 'olive', userName: 'olive@example.com', timestamp: 2000 });
    await legacy.audit.sealPending();
    const [one, two] = [legacy.get('events/old1'), legacy.get('events/old2')];
    expect(one.route).toBeUndefined();
    expect(one.device).toBeUndefined();
    expect(one.userName).toBeUndefined();
    expect(two.userName).toBeUndefined();
    expect(await legacy.vault.open(one.pii, 'events/old1')).toEqual({ userName: 'Pat', route: '[[5,6]]', device: 'Pixel' });
    expect(await legacy.vault.open(two.pii, 'events/old2')).toEqual({ email: 'olive@example.com' });
    expect((await verifyChain(legacy.docs('events'))).ok).toBe(true);
  });
});

describe('identity: private data, passkeys and step-up', () => {
  const w = world();
  let grant;

  beforeAll(() => {
    w.write('admins/olive', {});
    w.write('players/olive', { name: 'Olive' });
    w.write('players/pat', { name: 'Pat Realname', lastSeenAt: 123 });
  });

  test('sign-in check-in keeps email and real name encrypted, and clears a real-name nickname', async () => {
    const result = await w.identityOp('pat', 'profile.checkIn');
    expect(result.nicknameNeeded).toBe(true);
    const player = w.get('players/pat');
    expect(player.name).toBe(null);
    expect(player.lastSeenAt).toBeUndefined();
    const privateDoc = w.get('identityPrivate/pat');
    expect(JSON.stringify(privateDoc)).not.toMatch(/pat@example\.com|Realname/);
    expect(await w.vault.open(privateDoc.pii, 'identityPrivate/pat')).toMatchObject({ email: 'pat@example.com', realName: 'Pat Realname', lastSignInIp: '198.51.100.23' });
    const signIn = w.events().find(e => e.type === 'sign_in' && e.userId === 'pat');
    expect(signIn.piiFields).toEqual(['email', 'ip', 'userAgent']);

    expect((await w.identityOp('olive', 'profile.checkIn')).nicknameNeeded).toBe(false);   // 'Olive' isn't her real name
    expect(w.get('players/olive').name).toBe('Olive');
  });

  test('nicknames are set through the server and checked against the name rules; bad old ones are cleared', async () => {
    const refused = await errorOf(w.identityOp('pat', 'profile.setNickname', { name: 'Big Dick 69' }));
    expect(refused.code).toBe('invalid-argument');
    expect(w.events().some(e => e.type === 'nickname_refused' && e.userId === 'pat')).toBe(true);
    expect(await w.identityOp('pat', 'profile.setNickname', { name: '  Trail   Blazer ' })).toEqual({ name: 'Trail Blazer' });
    expect(w.get('players/pat').name).toBe('Trail Blazer');
    expect(w.events().find(e => e.type === 'nickname_change' && e.userId === 'pat')).toMatchObject({ from: null, to: 'Trail Blazer' });

    w.write('players/pat', { name: 'B1g T1ts' }, true);   // e.g. set before the name rules existed
    expect((await w.identityOp('pat', 'profile.checkIn')).nicknameNeeded).toBe(true);
    expect(w.get('players/pat').name).toBe(null);
    expect(w.events().filter(e => e.type === 'nickname_cleared' && e.userId === 'pat').pop()).toMatchObject({ reason: 'breaks the name rules', from: 'B1g T1ts' });
    await w.identityOp('pat', 'profile.setNickname', { name: 'Trail Blazer' });
  });

  test('team names are checked by the server too', async () => {
    expect((await errorOf(w.identityOp('pat', 'team.create', { name: 'Big Dick Energy' }))).code).toBe('invalid-argument');
  });

  test('passkeys are for organisers; the first needs enrolment opened by a project owner, a recent sign-in and the site\'s own address', async () => {
    expect((await errorOf(w.identityOp('pat', 'passkey.registerOptions'))).code).toBe('permission-denied');
    expect((await errorOf(w.identityOp('olive', 'passkey.registerOptions', {}, { origin: 'https://evil.example' }))).code).toBe('failed-precondition');
    // A stolen password alone: enrolment isn't open, so no passkey can be added
    expect(await w.identityOp('olive', 'organiser.status')).toEqual({ admin: true, roles: ['superadmin'], areas: null, hasPasskey: false, canEnrol: false, session: null });
    expect((await errorOf(w.identityOp('olive', 'passkey.registerOptions'))).details).toEqual({ reason: 'enrolment-closed' });
    w.write('admins/olive', { passkeyEnrolUntil: Date.now() - 1 });
    expect((await errorOf(w.identityOp('olive', 'passkey.registerOptions'))).details).toEqual({ reason: 'enrolment-closed' });
    w.write('admins/olive', { passkeyEnrolUntil: Date.now() + 30 * 60e3 });
    expect((await w.identityOp('olive', 'organiser.status')).canEnrol).toBe(true);
    const stale = await errorOf(w.identityOp('olive', 'passkey.registerOptions', {}, { token: { authTime: Date.now() - 3600e3 } }));
    expect(stale.details).toEqual({ reason: 'recent-sign-in-required' });

    const { challengeId, options } = await w.identityOp('olive', 'passkey.registerOptions');
    await w.identityOp('olive', 'passkey.register', { challengeId, response: { id: 'key-1', challenge: options.challenge }, label: 'Laptop' });
    expect(w.get('passkeys/key-1')).toMatchObject({ uid: 'olive', label: 'Laptop', rpID: 'questconquer-dev.web.app' });
    expect(w.get('admins/olive').passkeyEnrolUntil).toBeUndefined();   // the first passkey closes enrolment
    expect(w.events().find(e => e.type === 'passkey_added')).toMatchObject({ firstPasskey: true, severity: 'high' });
    // A challenge works once
    expect((await errorOf(w.identityOp('olive', 'passkey.register', { challengeId, response: { id: 'key-x', challenge: options.challenge } }))).code).toBe('failed-precondition');
  });

  test('a second passkey needs the first: a stolen login alone cannot add one', async () => {
    const refused = await errorOf(w.identityOp('olive', 'passkey.registerOptions'));
    expect(refused.details).toEqual({ reason: 'step-up-required' });
  });

  test('step-up: the passkey signs the challenge and gets a 5-minute grant; forgeries are refused and logged', async () => {
    const forged = await w.identityOp('olive', 'stepUp.options', { purpose: 'pii' });
    const failure = await errorOf(w.identityOp('olive', 'stepUp.verify', { challengeId: forged.challengeId, purpose: 'pii', response: { id: 'key-1', challenge: forged.options.challenge, forged: true } }));
    expect(failure.code).toBe('permission-denied');
    expect(w.events().some(e => e.type === 'step_up_failed')).toBe(true);

    const { challengeId, options } = await w.identityOp('olive', 'stepUp.options', { purpose: 'pii' });
    grant = await w.identityOp('olive', 'stepUp.verify', { challengeId, purpose: 'pii', response: { id: 'key-1', challenge: options.challenge } });
    expect(grant.expiresAt - Date.now()).toBeGreaterThan(4 * 60e3);
    expect(w.get('passkeys/key-1').counter).toBe(1);
    expect(await w.identity.checkGrant(grant.grantId, 'olive', 'pii')).toBe(true);
    expect(await w.identity.checkGrant(grant.grantId, 'olive', 'passkey')).toBe(false);
    expect(await w.identity.checkGrant(grant.grantId, 'pat', 'pii')).toBe(false);
  });

  test('organiser tools need an organiser session: a passkey check in the last 30 minutes, from the same sign-in', async () => {
    const needsSession = { reason: 'organiser-session-required' };
    expect((await errorOf(w.auditOp('olive', 'log.page'))).details).toEqual(needsSession);
    expect((await errorOf(w.identityOp('olive', 'team.adminCreate', { name: 'Green Walkers' }))).details).toEqual(needsSession);
    expect((await errorOf(w.reveal('olive', { grantId: grant.grantId, reason: 'Checking a reported cheat', playerId: 'pat' }))).details).toEqual(needsSession);
    // A grant for another purpose doesn't start a session
    expect((await w.identityOp('olive', 'organiser.status')).session).toBe(null);
    expect((await errorOf(w.identityOp('olive', 'stepUp.options', { purpose: 'everything' }))).code).toBe('invalid-argument');

    const { challengeId, options } = await w.identityOp('olive', 'stepUp.options', { purpose: 'organiser' });
    const session = await w.identityOp('olive', 'stepUp.verify', { challengeId, purpose: 'organiser', response: { id: 'key-1', challenge: options.challenge } });
    expect(session.expiresAt - Date.now()).toBeGreaterThan(29 * 60e3);
    expect(w.get('organiserSessions/olive')).toMatchObject({ authTime: AUTH_TIME, passkeyId: 'key-1' });
    expect((await w.identityOp('olive', 'organiser.status')).session).toEqual({ expiresAt: session.expiresAt });
    expect((await w.auditOp('olive', 'log.page', { limit: 5 })).events.length).toBeGreaterThan(0);

    // Someone signing in separately with the password (a different sign-in time) doesn't share it
    const otherSignIn = { token: { authTime: AUTH_TIME + 5000 } };
    expect((await errorOf(w.auditOp('olive', 'log.page', {}, otherSignIn))).details).toEqual(needsSession);
    expect((await w.identityOp('olive', 'organiser.status', {}, otherSignIn)).session).toBe(null);
    // Nor does a non-organiser, and it ends after 30 minutes
    expect((await errorOf(w.auditOp('pat', 'log.page'))).code).toBe('permission-denied');
    w.write('organiserSessions/olive', { expiresAt: Date.now() - 1 }, true);
    expect((await errorOf(w.auditOp('olive', 'log.page'))).details).toEqual(needsSession);
    w.organiserSession('olive');
  });

  test('revealing personal data needs an organiser, a reason and a live passkey grant; each reveal is logged', async () => {
    const signIn = w.events().find(e => e.type === 'sign_in' && e.userId === 'pat');
    expect((await errorOf(w.reveal('pat', { grantId: grant.grantId, reason: 'curious about it', eventId: signIn.id }))).code).toBe('permission-denied');
    expect((await errorOf(w.reveal('olive', { grantId: grant.grantId, reason: 'why', eventId: signIn.id }))).code).toBe('invalid-argument');
    const noGrant = await errorOf(w.reveal('olive', { grantId: 'made-up', reason: 'Checking a reported cheat', eventId: signIn.id }));
    expect(noGrant.details).toEqual({ reason: 'step-up-required' });

    const event = await w.reveal('olive', { grantId: grant.grantId, reason: 'Checking a reported cheat', eventId: signIn.id });
    expect(event.fields).toMatchObject({ email: 'pat@example.com', ip: '198.51.100.23' });
    const account = await w.reveal('olive', { grantId: grant.grantId, reason: 'Checking a reported cheat', playerId: 'pat' });
    expect(account.fields).toMatchObject({ email: 'pat@example.com', realName: 'Pat Realname' });

    const reveals = w.events().filter(e => e.type === 'pii_reveal');
    expect(reveals).toHaveLength(2);
    expect(reveals[0]).toMatchObject({ userId: 'olive', reason: 'Checking a reported cheat', eventId: signIn.id, fieldsRevealed: ['email', 'ip', 'provider', 'userAgent'].filter(f => Object.keys(event.fields).includes(f)) });

    w.write(`stepUpGrants/${grant.grantId}`, { expiresAt: Date.now() - 1 }, true);
    expect((await errorOf(w.reveal('olive', { grantId: grant.grantId, reason: 'Checking a reported cheat', playerId: 'pat' }))).details).toEqual({ reason: 'step-up-required' });
  });
});

describe('direct database edits are audited with who made them', () => {
  const w = world();
  const by = uid => ({ authType: 'authenticated', authId: uid });

  test('quest edits by an organiser; the server\'s own standings updates are not noise', async () => {
    await w.changes.record('quests', 'q1', null, { title: 'Hold the park', startsAt: 1, endsAt: 2 }, by('olive'));
    await w.changes.record('quests', 'q1', { title: 'Hold the park', endsAt: 2 }, { title: 'Hold the park', endsAt: 3 }, by('olive'));
    await w.changes.record('quests', 'q1', { title: 'Hold the park', live: { a: 1 } }, { title: 'Hold the park', live: { a: 2 } }, { authType: 'service_account' });
    const quests = w.events().filter(e => e.type.startsWith('quest_'));
    expect(quests.map(e => e.type)).toEqual(['quest_created', 'quest_changed']);
    expect(quests[1]).toMatchObject({ changedFields: ['endsAt'], actor: { uid: 'olive' } });
  });

  test('organiser rights granted in the console, nickname changes and settings are recorded; presence is not', async () => {
    const before = w.events().length;
    await w.changes.record('admins', 'mallory', null, {}, { authType: 'unknown', authId: 'someone@example.com' });
    await w.changes.record('players', 'pat', { name: 'Pat' }, { name: 'Speedy' }, by('pat'));
    await w.changes.record('players', 'pat', { name: 'Speedy', lastActiveAt: 1 }, { name: 'Speedy', lastActiveAt: 2 }, by('pat'));
    await w.changes.record('settings', 'game', { minPerimeterKm: 3 }, { minPerimeterKm: 2 }, by('olive'));
    const added = w.events().slice(before);
    expect(added.map(e => e.type)).toEqual(['admin_granted', 'nickname_change', 'settings_change']);
    expect(added[0]).toMatchObject({ targetUserId: 'mallory', severity: 'high', actor: { authId: null, provider: 'unknown' }, piiFields: ['email'] });
    expect(JSON.stringify(added[0])).not.toContain('someone@example.com');
    expect(added[2].values).toEqual({ minPerimeterKm: { from: 3, to: 2 } });
  });

  test('a service account changing sensitive records without the game\'s tools is logged and alerted; the tools are logged quietly', async () => {
    const serviceAccount = { authType: 'service_account' };
    const before = w.events().length;
    const intents = createChangeIntents({ db: w.db, FieldValue: w.FieldValue });

    // A script: an organiser's record, a passkey, a verification, a suspension, a nickname
    await w.changes.record('admins', 'mallory', null, { roles: ['superadmin'] }, serviceAccount);
    await w.changes.record('admins', 'mallory', { roles: ['questadmin'] }, { roles: ['superadmin'] }, serviceAccount);
    await w.changes.record('admins', 'mallory', { roles: ['superadmin'] }, null, serviceAccount);
    await w.changes.record('passkeys', 'k1', null, { uid: 'mallory', publicKey: 'x' }, serviceAccount);
    await w.changes.record('verifiedAccounts', 'mallory', null, { by: 'nobody' }, serviceAccount);
    await w.changes.record('suspensions', 'mallory', { since: 1 }, null, serviceAccount);
    await w.changes.record('players', 'pat', { name: 'Pat' }, { name: 'Sneaky' }, serviceAccount);
    let added = w.events().slice(before);
    expect(added.map(e => e.type)).toEqual(Array(7).fill('direct_db_change'));
    expect(added[0]).toMatchObject({ collection: 'admins', docId: 'mallory', action: 'created', how: 'service_account', severity: 'high', targetUserId: 'mallory' });
    expect(added[3]).toMatchObject({ collection: 'passkeys', targetUserId: 'mallory' });
    expect(w.docs('alerts').filter(a => a.type === 'direct_db_change').length).toBeGreaterThanOrEqual(1);
    expect(w.docs('alerts').find(a => a.type === 'direct_db_change')).toMatchObject({ severity: 'critical' });

    // The same through the tools: still logged, not alerted. One note covers one change
    const mid = w.events().length;
    const alertsBefore = w.docs('alerts').length;
    await intents.expect('admins', 'ann');
    await w.changes.record('admins', 'ann', null, { roles: ['questadmin'] }, serviceAccount);
    expect(w.events().slice(mid).map(e => e.type)).toEqual(['server_record_change']);
    expect(w.docs('alerts').length).toBe(alertsBefore);
    await w.changes.record('admins', 'ann', { roles: ['questadmin'] }, { roles: ['superadmin'] }, serviceAccount);
    expect(w.events().slice(mid).map(e => e.type)).toEqual(['server_record_change', 'direct_db_change']);

    // A passkey being used isn't a change worth logging
    const used = w.events().length;
    await w.changes.record('passkeys', 'k1', { uid: 'mallory', counter: 1 }, { uid: 'mallory', counter: 2, lastUsedAt: 5 }, serviceAccount);
    expect(w.events().length).toBe(used);
  });

  test('a note goes stale, and covers one change', async () => {
    let time = 1000;
    const intents = createChangeIntents({ db: w.db, FieldValue: w.FieldValue, now: () => time });
    await intents.expect('admins', 'old');
    time += INTENT_TTL_MS + 1;
    expect(await intents.consume('admins', 'old')).toBe(false);
    expect(await intents.consume('admins', 'never')).toBe(false);
    await intents.expect('admins', 'two');
    await intents.expect('admins', 'two');
    expect(await intents.consume('admins', 'two')).toBe(true);
    expect(await intents.consume('admins', 'two')).toBe(true);
    expect(await intents.consume('admins', 'two')).toBe(false);
  });

  test('opening passkey enrolment is recorded and raises an alert; it is not a new organiser', async () => {
    const until = Date.now() + 30 * 60e3;
    const before = w.events().length;
    await w.changes.record('admins', 'mallory', {}, { passkeyEnrolUntil: { toMillis: () => until } }, { authType: 'unknown', authId: 'owner@example.com' });
    await w.changes.record('admins', 'mallory', { passkeyEnrolUntil: until }, {}, { authType: 'service_account' });
    const added = w.events().slice(before);
    expect(added.map(e => e.type)).toEqual(['passkey_enrolment_opened', 'direct_db_change']);   // a service account, with no note from the server
    expect(added[0]).toMatchObject({ targetUserId: 'mallory', until, severity: 'high' });
    expect(w.docs('alerts').find(a => a.type === 'passkey_enrolment_opened')).toMatchObject({ severity: 'warning', subject: { kind: 'player', id: 'mallory' } });
  });
});
