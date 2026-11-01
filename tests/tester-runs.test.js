// Tester sign-up and per-run feedback: a signed-up tester who starts a GPS recording is emailed a
// link to the feedback page for that run, and feedback sent from it is tied to the run.

import { describe, test, expect, beforeAll } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
import { createFakeFirestore } from './support/fake-firestore.js';
import { fakeWebauthn, ORIGIN } from './support/fake-webauthn.js';

const quiet = { info() {}, warn() {}, error() {} };
const AUTH_TIME = Date.now() - 60e3;
const SITE = 'https://questconquer-dev.web.app';

function world() {
  const fake = createFakeFirestore();
  const vault = createLocalVault();
  const sent = [];
  const authEmails = { sam: 'Sam@Example.com', pat: 'pat@example.com' };
  const authAdmin = { getUser: async uid => ({ emailVerified: true, uid, email: authEmails[uid] || null, metadata: {}, providerData: [] }) };
  const server = createGameServer({
    db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault, webauthn: fakeWebauthn,
    authAdmin, mailer: { send: async message => sent.push(message) }, siteUrl: SITE
  });
  const ctx = (uid, extra = {}) => ({ uid, signInProvider: uid ? 'google.com' : null, ip: '198.51.100.7', userAgent: 'Test', origin: ORIGIN, token: uid ? { authTime: AUTH_TIME } : null, ...extra });
  const op = (name, payload, extra) => server.feedback.api.handle(name, payload, ctx(null, extra));
  // What processSession does when the app creates a session
  const startRun = (sessionId, fields) => {
    const session = { status: 'recording', mode: 'gps', startedAt: Date.now(), ...fields };
    fake.write(`sessions/${sessionId}`, session);
    return server.feedback.onSessionWritten(sessionId, null, session);
  };
  return {
    ...fake, ...server, vault, sent, op, startRun,
    identityOp: (uid, name, payload = {}) => server.identity.api.handle(name, payload, ctx(uid)),
    reveal: (uid, payload) => server.audit.piiApi.handle('reveal', payload, ctx(uid))
  };
}

const errorOf = promise => promise.then(() => null, error => error);
const tokenOf = mail => mail.text.match(/run=([a-f0-9]+)/)[1];
const signUp = { name: 'Sam Tester', email: 'sam@example.com', os: 'android', osVersion: '15', brand: 'Samsung', model: 'Galaxy S23' };

describe('tester sign-up and run emails', () => {
  const w = world();

  beforeAll(() => {
    w.write('admins/olive', {});
    w.write('players/olive', { name: 'Olive' });
    w.write('passkeys/key-olive', { uid: 'olive', publicKey: 'AQID', counter: 0, rpID: 'questconquer-dev.web.app' });
    w.write('organiserSessions/olive', { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME });
  });

  test('sign-up checks what\'s sent and stores the email only sealed', async () => {
    expect((await errorOf(w.op('tester.signUp', { ...signUp, name: '' }))).code).toBe('invalid-argument');
    expect((await errorOf(w.op('tester.signUp', { ...signUp, email: 'nope' }))).code).toBe('invalid-argument');
    expect((await errorOf(w.op('tester.signUp', { ...signUp, os: 'blackberry' }))).code).toBe('invalid-argument');
    expect((await errorOf(w.op('tester.signUp', { ...signUp, osVersion: '' }))).code).toBe('invalid-argument');
    expect((await errorOf(w.op('tester.signUp', { ...signUp, brand: '' }))).code).toBe('invalid-argument');
    expect(await w.op('tester.signUp', signUp)).toEqual({ ok: true });
    const [tester] = w.docs('testers');
    expect(tester).toMatchObject({ name: 'Sam Tester', os: 'android', osVersion: '15', brand: 'Samsung', model: 'Galaxy S23', runs: 0 });
    expect(JSON.stringify(tester)).not.toMatch(/sam@example\.com/i);
    expect(w.docs('alerts').find(a => a.type === 'tester_signed_up')).toMatchObject({ title: 'New tester: Sam Tester' });
  });

  test('signing up again with the same email updates the details', async () => {
    await w.op('tester.signUp', { ...signUp, email: ' SAM@example.com', osVersion: '16' });
    expect(w.docs('testers')).toHaveLength(1);
    expect(w.docs('testers')[0].osVersion).toBe('16');
    expect(w.docs('events').some(e => e.type === 'tester_updated')).toBe(true);
  });

  test('a signed-up tester starting a GPS run gets an email with a link for that run', async () => {
    await w.startRun('run-1', { userId: 'sam' });
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0].to).toBe('Sam@Example.com');
    expect(w.sent[0].text).toContain(`${SITE}/feedback.html?run=`);
    const run = w.get('testerRuns/run-1');
    expect(run).toMatchObject({ testerId: w.docs('testers')[0].id, userId: 'sam', token: tokenOf(w.sent[0]) });
    expect(run.emailedAt).toBeTruthy();
    expect(w.docs('testers')[0].runs).toBe(1);
  });

  test('one email per run, and none for non-testers, uploads or test drawings', async () => {
    await w.feedback.onSessionWritten('run-1', null, { mode: 'gps', userId: 'sam' });   // trigger fired twice
    await w.feedback.onSessionWritten('run-1', { status: 'recording' }, { status: 'finished', mode: 'gps', userId: 'sam' });
    await w.startRun('run-pat', { userId: 'pat' });
    await w.startRun('run-gpx', { userId: 'sam', mode: 'gpx' });
    await w.startRun('run-click', { userId: 'sam', mode: 'click' });
    expect(w.sent).toHaveLength(1);
    await w.startRun('run-2', { userId: 'sam' });
    expect(w.sent).toHaveLength(2);
    expect(tokenOf(w.sent[1])).not.toBe(tokenOf(w.sent[0]));
  });

  test('the link fills in the tester\'s details; a bad link is refused', async () => {
    const details = await w.op('run.get', { run: tokenOf(w.sent[0]) });
    expect(details).toMatchObject({ name: 'Sam Tester', platform: 'android-app', deviceModel: 'Samsung Galaxy S23', osVersion: 'Android 16', responded: false });
    expect((await errorOf(w.op('run.get', { run: 'f'.repeat(48) }))).code).toBe('not-found');
    expect((await errorOf(w.op('run.get', { run: 'not a token' }))).code).toBe('not-found');
  });

  test('feedback from a run link is tied to the run, needs no email, and organisers can reveal the tester\'s', async () => {
    const run = tokenOf(w.sent[0]);
    const { id } = await w.op('response.submit', { name: 'Sam Tester', platform: 'android-app', run, results: { 'record-stop': { status: 'broken', comment: 'Needed two taps' } } });
    const saved = w.get(`testerFeedback/${id}`);
    expect(saved).toMatchObject({ runId: 'run-1', testerId: w.docs('testers')[0].id, emailHash: w.docs('testers')[0].id, userId: 'sam', pii: null });
    expect(w.get('testerRuns/run-1').feedbackIds).toEqual([id]);
    expect((await w.op('run.get', { run })).responded).toBe(true);

    // A second run gets a separate response
    const second = await w.op('response.submit', { name: 'Sam Tester', platform: 'android-app', run: tokenOf(w.sent[1]), comments: 'Fine this time' });
    expect(w.get(`testerFeedback/${second.id}`).runId).toBe('run-2');

    const { challengeId, options } = await w.identityOp('olive', 'stepUp.options', { purpose: 'pii' });
    const { grantId } = await w.identityOp('olive', 'stepUp.verify', { challengeId, purpose: 'pii', response: { id: 'key-olive', challenge: options.challenge } });
    expect((await w.reveal('olive', { grantId, reason: 'Following up on the stop button', feedbackId: id })).fields).toEqual({ email: 'sam@example.com' });
  });

  test('a bad run link is refused rather than saved unlinked; without a link the email is still needed', async () => {
    expect((await errorOf(w.op('response.submit', { name: 'Sam', platform: 'android-app', run: 'a'.repeat(48), comments: 'x' }))).code).toBe('not-found');
    expect((await errorOf(w.op('response.submit', { name: 'Sam', platform: 'android-app', comments: 'x' }))).code).toBe('invalid-argument');
  });

  test('without a mailer the run is still recorded', async () => {
    const fake = createFakeFirestore();
    const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault: createLocalVault(), webauthn: fakeWebauthn,
      authAdmin: { getUser: async uid => ({ emailVerified: true, uid, email: 'sam@example.com' }) } });
    await server.feedback.api.handle('tester.signUp', signUp, { ip: '1.2.3.4' });
    await server.feedback.onSessionWritten('s1', null, { mode: 'gps', userId: 'sam', startedAt: 1 });
    expect(fake.get('testerRuns/s1')).toMatchObject({ userId: 'sam', emailedAt: null });
  });

  test('a failing mailer never breaks the activity', async () => {
    const fake = createFakeFirestore();
    const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault: createLocalVault(), webauthn: fakeWebauthn,
      authAdmin: { getUser: async uid => ({ emailVerified: true, uid, email: 'sam@example.com' }) }, mailer: { send: async () => { throw new Error('SMTP down'); } } });
    await server.feedback.api.handle('tester.signUp', signUp, { ip: '1.2.3.4' });
    await expect(server.feedback.onSessionWritten('s1', null, { mode: 'gps', userId: 'sam' })).resolves.toBeUndefined();
    expect(fake.get('testerRuns/s1').emailedAt).toBeNull();
  });
});
