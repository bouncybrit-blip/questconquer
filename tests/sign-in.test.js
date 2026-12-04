// Sign-in: always to a real account. Anonymous accounts (from before logins, and switched off in
// Firebase) are never linked to a new sign-in, and each signed-in player starts the game once.

import { describe, test, expect, vi } from 'vitest';
import { createIdentityClient } from '@questconquer/identity/client';

// Firebase Auth, as far as sign-in goes: one listener, and the calls the client may make
function fakeAuth(startUser = null) {
  const listeners = [];
  const calls = [];
  const auth = {
    currentUser: startUser,
    onAuthStateChanged(cb) {
      listeners.push(cb);
      cb(auth.currentUser);
      return () => {};
    },
    // The listener fires on every sign-in (Firebase does, even for the same account again)
    setUser(user) {
      auth.currentUser = user;
      listeners.forEach(cb => cb(user));
    }
  };
  const signInAs = (name, uid) => async (...args) => {
    calls.push([name, ...args]);
    const user = { uid, isAnonymous: false, sendEmailVerification: vi.fn(async () => {}) };
    auth.setUser(user);
    return { user };
  };
  auth.signInWithPopup = signInAs('signInWithPopup', 'google-uid');
  auth.signInWithCredential = signInAs('signInWithCredential', 'phone-uid');
  auth.signInWithEmailAndPassword = signInAs('signInWithEmailAndPassword', 'email-uid');
  auth.createUserWithEmailAndPassword = signInAs('createUserWithEmailAndPassword', 'new-uid');
  auth.signOut = async () => { calls.push(['signOut']); auth.setUser(null); };
  return { auth, calls };
}

// An anonymous account left on the device: linking it would fail the test
function leftoverAnonymous() {
  const link = vi.fn(async () => { throw new Error('anonymous account must not be linked'); });
  return { uid: 'old-anon', isAnonymous: true, linkWithPopup: link, linkWithCredential: link };
}

const firebase = {
  auth: {
    GoogleAuthProvider: class {},
    EmailAuthProvider: { credential: (email, password) => ({ email, password }) }
  }
};

function client(auth, nativeSignIn = null) {
  return createIdentityClient({ firebase, db: {}, auth, api: async () => ({}), nativeSignIn });
}

describe('sign-in', () => {
  test('a sign-in starts the game once', async () => {
    const { auth } = fakeAuth();
    const identity = client(auth);
    const signedIn = vi.fn();
    const signedOut = vi.fn();
    identity.onSignIn(signedIn, signedOut);
    expect(signedOut).toHaveBeenCalledTimes(1);

    await identity.signIn.google();
    // Firebase may report the same player again (a token refresh, another tab): still once
    auth.setUser({ ...auth.currentUser });
    expect(signedIn).toHaveBeenCalledTimes(1);
    expect(signedIn.mock.calls[0][0].uid).toBe('google-uid');
  });

  test('signing out and in again starts the game again', async () => {
    const { auth } = fakeAuth();
    const identity = client(auth);
    const signedIn = vi.fn();
    identity.onSignIn(signedIn, () => {});
    await identity.signIn.email('a@example.com', 'secret1');
    await identity.signOut();
    await identity.signIn.email('a@example.com', 'secret1');
    expect(signedIn).toHaveBeenCalledTimes(2);
  });

  test('an anonymous account on the device is signed out, and shows the sign-in screen', async () => {
    const anon = leftoverAnonymous();
    const { auth, calls } = fakeAuth(anon);
    const signedIn = vi.fn();
    const signedOut = vi.fn();
    client(auth).onSignIn(signedIn, signedOut);
    await Promise.resolve();
    expect(calls).toContainEqual(['signOut']);
    expect(signedIn).not.toHaveBeenCalled();
    // Never handed on (it used to be, to say its land could be kept)
    expect(signedOut.mock.calls.every(args => args.length === 0)).toBe(true);
    expect(auth.currentUser).toBe(null);
  });

  test.each([
    ['Google (browser)', identity => identity.signIn.google(), 'signInWithPopup'],
    ['email', identity => identity.signIn.email('a@example.com', 'secret1'), 'signInWithEmailAndPassword'],
    ['a new email account', identity => identity.signIn.createAccount('a@example.com', 'secret1'), 'createUserWithEmailAndPassword']
  ])('%s: a fresh account, never linked to an anonymous one left on the device', async (_, signIn, method) => {
    const anon = leftoverAnonymous();
    const { auth, calls } = fakeAuth();
    auth.currentUser = anon;   // still there when the button is pressed
    const { user } = await signIn(client(auth));
    expect(anon.linkWithPopup).not.toHaveBeenCalled();
    expect(calls.map(([name]) => name)).toEqual([method]);
    expect(user.uid).not.toBe('old-anon');
  });

  test('a new email account is sent its verification link straight away', async () => {
    const { auth } = fakeAuth();
    const { user } = await client(auth).signIn.createAccount('a@example.com', 'secret1');
    expect(user.sendEmailVerification).toHaveBeenCalledTimes(1);
  });

  test('a verification email that fails to send does not stop the sign-up', async () => {
    const { auth } = fakeAuth();
    const create = auth.createUserWithEmailAndPassword;
    auth.createUserWithEmailAndPassword = async (...args) => {
      const result = await create(...args);
      result.user.sendEmailVerification = vi.fn(async () => { throw Object.assign(new Error('quota'), { code: 'auth/too-many-requests' }); });
      return result;
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { user } = await client(auth).signIn.createAccount('a@example.com', 'secret1');
    expect(user.uid).toBe('new-uid');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  test('phone sign-in (Google and Apple in the apps) uses the credential directly', async () => {
    const anon = leftoverAnonymous();
    const { auth, calls } = fakeAuth();
    auth.currentUser = anon;
    const identity = client(auth, { google: async () => 'google-credential', apple: async () => 'apple-credential' });
    await identity.signIn.google();
    await identity.signIn.apple();
    expect(anon.linkWithCredential).not.toHaveBeenCalled();
    expect(calls).toEqual([['signInWithCredential', 'google-credential'], ['signInWithCredential', 'apple-credential']]);
  });
});
