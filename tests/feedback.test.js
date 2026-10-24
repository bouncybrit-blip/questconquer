// Tester feedback: a public page (no sign-in) submits through feedback_v1, which checks and limits it;
// the email is sealed and only revealed to organisers with a passkey check.

import { describe, test, expect, beforeAll } from 'vitest';
import { createGameServer } from '../functions/src/server.js';
import { createLocalVault } from '@questconquer/platform/server';
import { createFakeFirestore } from './support/fake-firestore.js';
import { fakeWebauthn, ORIGIN } from './support/fake-webauthn.js';

const quiet = { info() {}, warn() {}, error() {} };
const AUTH_TIME = Date.now() - 60e3;

function world() {
  const fake = createFakeFirestore();
  const vault = createLocalVault();
  const server = createGameServer({ db: fake.db, FieldValue: fake.FieldValue, logger: quiet, sleep: async () => {}, vault, webauthn: fakeWebauthn });
  const ctx = (uid, extra = {}) => ({ uid, signInProvider: uid ? 'google.com' : null, ip: '198.51.100.7', userAgent: 'Test', origin: ORIGIN, token: uid ? { authTime: AUTH_TIME } : null, ...extra });
  return {
    ...fake, ...server, vault,
    submit: (payload, extra) => server.feedback.api.handle('response.submit', payload, ctx(null, extra)),
    identityOp: (uid, op, payload = {}) => server.identity.api.handle(op, payload, ctx(uid)),
    reveal: (uid, payload) => server.audit.piiApi.handle('reveal', payload, ctx(uid))
  };
}

const errorOf = promise => promise.then(() => null, error => error);
const valid = {
  name: 'Sam Tester', email: 'Sam@Example.com', platform: 'android-app', deviceModel: 'Galaxy S23', osVersion: 'Android 15',
  results: { 'sign-in-google': { status: 'works' }, 'record-screen-off': { status: 'broken', comment: 'Stopped after 10 minutes' }, 'team-create': { status: 'untested' } },
  comments: 'Fun so far!'
};

describe('tester feedback', () => {
  const w = world();

  beforeAll(() => {
    w.write('admins/olive', {});
    w.write('players/olive', { name: 'Olive' });
    w.write('passkeys/key-olive', { uid: 'olive', publicKey: 'AQID', counter: 0, rpID: 'questconquer-dev.web.app' });
    w.write('organiserSessions/olive', { expiresAt: Date.now() + 30 * 60e3, authTime: AUTH_TIME });
  });

  test('anyone can submit without signing in; what\'s sent is checked', async () => {
    expect((await errorOf(w.submit({ ...valid, name: '' }))).code).toBe('invalid-argument');
    expect((await errorOf(w.submit({ ...valid, email: 'not an email' }))).code).toBe('invalid-argument');
    expect((await errorOf(w.submit({ ...valid, platform: 'toaster' }))).code).toBe('invalid-argument');
    expect((await errorOf(w.submit({ ...valid, results: {}, comments: '' }))).code).toBe('invalid-argument');
    const { id } = await w.submit({ ...valid, results: { ...valid.results, 'Bad Id!': { status: 'works' }, 'map-loads': { status: 'maybe' } } });
    const saved = w.get(`testerFeedback/${id}`);
    expect(saved).toMatchObject({ name: 'Sam Tester', platform: 'android-app', deviceModel: 'Galaxy S23', comments: 'Fun so far!', counts: { works: 1, broken: 1, untested: 1 } });
    expect(Object.keys(saved.results).sort()).toEqual(['record-screen-off', 'sign-in-google', 'team-create']);
    expect(saved.results['record-screen-off']).toEqual({ status: 'broken', comment: 'Stopped after 10 minutes' });
  });

  test('the email is stored only sealed; a hash groups one tester\'s responses', async () => {
    const [saved] = w.docs('testerFeedback');
    expect(JSON.stringify(saved)).not.toMatch(/sam@example\.com/i);
    const second = await w.submit({ ...valid, email: 'sam@example.com ' });
    expect(w.get(`testerFeedback/${second.id}`).emailHash).toBe(saved.emailHash);
  });

  test('each response is audited and raises an alert for organisers', async () => {
    expect(w.docs('events').find(e => e.type === 'feedback_submitted')).toMatchObject({ testerName: 'Sam Tester', platform: 'android-app', broken: 1 });
    expect(w.docs('alerts').find(a => a.type === 'tester_feedback')).toMatchObject({ severity: 'info', title: 'Tester feedback from Sam Tester', subject: { kind: 'feedback' } });
  });

  test('organisers reveal a tester\'s email with a passkey check and a reason, and it\'s audited', async () => {
    const [saved] = w.docs('testerFeedback');
    const { challengeId, options } = await w.identityOp('olive', 'stepUp.options', { purpose: 'pii' });
    const { grantId } = await w.identityOp('olive', 'stepUp.verify', { challengeId, purpose: 'pii', response: { id: 'key-olive', challenge: options.challenge } });
    expect((await w.reveal('olive', { grantId, reason: 'Following up on a bug', feedbackId: saved.id })).fields).toEqual({ email: 'sam@example.com' });
    expect(w.docs('events').find(e => e.type === 'pii_reveal')).toMatchObject({ feedbackId: saved.id, fieldsRevealed: ['email'] });
  });

  test('at most 20 responses a day from one network address', async () => {
    const other = { ip: '203.0.113.9' };
    for (let i = 0; i < 20; i++) await w.submit({ ...valid, comments: `try ${i}` }, other);
    expect((await errorOf(w.submit(valid, other))).code).toBe('failed-precondition');
    expect(await w.submit(valid, { ip: '203.0.113.10' })).toHaveProperty('id');
  });
});
