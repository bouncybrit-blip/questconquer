/**
 * The iPhone app (and later Android): the same web app, running inside Capacitor. What works
 * differently there lives here, so the rest of the app only asks isNative() and calls these.
 *
 *   isNative()                     running in the app, not a browser
 *   openExternal(url)              in the app: Safari's in-app sheet; in a browser: a new tab
 *   nativeSignIn(firebase)         Google and Apple sign-in with the phone's own account screens
 *                                  (Google refuses sign-in inside an app's web view), returning a
 *                                  Firebase credential for the web SDK; null in a browser
 *   watchLocation({ onReadings, onError, onStats, … }) → { poll, stop }
 *                                  GPS that keeps recording with the screen off or the app in the
 *                                  background (the app shows the blue location pill), recorded
 *                                  natively and collected in batches; in a browser, the page's own
 *                                  geolocation. Readings look like the browser's
 *   recorderStatus(), recordedReadings(sessionId, after), clearRecorder()
 *                                  the native recorder's route, e.g. after the app was closed
 *   saveFile(name, text, type)     in the app: written to the app's files, then the share sheet (to
 *                                  Files, email…); in a browser: downloaded
 */

import { Capacitor, registerPlugin } from '@capacitor/core';
import { nativeCredentials } from './native-passkeys.js';
import { Browser } from '@capacitor/browser';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { FirebaseAuthentication } from '@capacitor-firebase/authentication';

// The app's own native route recorder (ios/App/App/RouteRecorderPlugin.swift)
const RouteRecorder = registerPlugin('RouteRecorder');
// Passkeys for private details (ios/App/App/VaultPasskeyPlugin.swift), iPhone only
const VaultPasskey = registerPlugin('VaultPasskey');

export const isNative = () => Capacitor.isNativePlatform();

/**
 * Native passkeys for private details, for the identity client: { credentials, rpId } in the
 * iPhone app when it has a website address for them (APP_PASSKEY_SITE), otherwise null
 */
export function nativeVaultPasskeys(rpId) {
  if (!rpId || !Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'ios') return null;
  return { credentials: nativeCredentials(VaultPasskey), rpId };
}
// 'ios', 'android' or 'web'
export const platform = () => Capacitor.getPlatform();
// How this device registers (identity device.register)
export const devicePlatform = () => (platform() === 'android' ? 'android-app' : platform() === 'ios' ? 'ios-app' : 'browser');

export async function openExternal(url) {
  if (isNative()) return Browser.open({ url });
  window.open(url, '_blank', 'noopener');
}

export async function saveFile(name, text, type = 'application/json') {
  if (isNative()) {
    const { uri } = await Filesystem.writeFile({ path: name, data: text, directory: Directory.Cache, encoding: Encoding.UTF8 });
    await Share.share({ title: name, files: [uri] });
    return;
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type }));
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}

/**
 * @param {Object} firebase - the Firebase compat namespace (for credentials)
 * @returns {Object|null} { google: async () => credential, apple: async () => credential }
 */
export function nativeSignIn(firebase) {
  if (!isNative()) return null;
  return {
    async google() {
      // skipNativeAuth (capacitor.config.json): the phone signs in to Google; the web SDK signs in to Firebase
      const { credential } = await FirebaseAuthentication.signInWithGoogle({ skipNativeAuth: true });
      return firebase.auth.GoogleAuthProvider.credential(credential.idToken, credential.accessToken);
    },
    // Sign in with Apple: the iPhone app only (Apple requires it there; Android doesn't need it)
    apple: platform() === 'ios' ? async () => {
      const { credential } = await FirebaseAuthentication.signInWithApple({ skipNativeAuth: true });
      return new firebase.auth.OAuthProvider('apple.com').credential({ idToken: credential.idToken, rawNonce: credential.nonce });
    } : null
  };
}

/**
 * Follow the phone's position until stopped.
 *
 * In a browser: the page's own geolocation, one reading at a time.
 * In the app: the native route recorder (ios/App/App/RouteRecorderPlugin.swift) records GPS itself,
 * so it carries on while iOS pauses this code (screen locked, app in the background), and keeps the
 * route in a file in case the app is closed. Its readings are collected in batches: every 2 seconds
 * while the game is on screen, and straight away when it comes back, so a long backlog arrives as
 * one batch rather than thousands of separate messages.
 *
 * @param {Object} options
 *   onReadings(positions)   readings in the browser's GeolocationPosition shape
 *                           ({ coords: { latitude, longitude, accuracy, speed }, timestamp, background })
 *   onError({ code, message })   code 1 = location permission denied, as in the browser
 *   onStats(stats, total)   the native recorder's counters (fixes, backgroundFixes, backgrounds,
 *                           memoryWarnings, errors, lastError, restoredFromFile) after each batch
 *   timeoutMs               how long the browser may take to produce a reading
 *   sessionId, resume       the activity; resume carries on with what the recorder already has
 *   after                   skip recorded readings up to this time (already on the server)
 * @returns {Object} { poll(): Promise, stop(): Promise } stop collects the last readings first
 */
export function watchLocation({ onReadings, onError, onStats = () => {}, timeoutMs = 30000, sessionId = null, resume = false, after = 0 }) {
  if (!isNative()) {
    const id = navigator.geolocation.watchPosition(position => onReadings([position]), onError,
      { enableHighAccuracy: true, maximumAge: 0, timeout: timeoutMs });
    return { poll: async () => {}, stop: async () => navigator.geolocation.clearWatch(id) };
  }

  let next = 0;
  let busy = null;
  let started = false;
  const fail = error => onError({ code: error.code === 'NOT_AUTHORIZED' ? 1 : 2, message: error.message || 'Location unavailable' });

  async function drain() {
    for (;;) {
      const batch = await RouteRecorder.read({ from: next });
      next = batch.next;
      onStats(batch.stats || {}, batch.total);
      const fresh = batch.points.filter(p => p.t > after).map(positionOf);
      if (fresh.length) onReadings(fresh);
      if (batch.next >= batch.total) return;
    }
  }
  // One collection at a time; a call while one is running waits for it
  const poll = () => {
    if (!started) return Promise.resolve();
    busy = busy || drain().catch(fail).finally(() => { busy = null; });
    return busy;
  };

  const timer = setInterval(() => { if (!document.hidden) poll(); }, 2000);
  const onVisible = () => { if (!document.hidden) poll(); };
  document.addEventListener('visibilitychange', onVisible);
  const ready = RouteRecorder.start({ sessionId, resume })
    .then(() => { started = true; return poll(); })
    .catch(fail);

  return {
    poll,
    async stop() {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      await ready;
      await poll();
      started = false;
      return RouteRecorder.stop().catch(() => null);
    }
  };
}

function positionOf(p) {
  return {
    coords: { latitude: p.lat, longitude: p.lng, accuracy: p.acc, speed: p.spd >= 0 ? p.spd : null },
    timestamp: p.t,
    background: Boolean(p.bg)
  };
}

/**
 * What the native recorder holds (the app only; null in a browser): after the app was closed or
 * reloaded mid-activity, the route it recorded for that session
 * @returns {Promise<Object|null>} { recording, sessionId, total, startedAt, stats, authorization }
 */
export async function recorderStatus() {
  if (!isNative()) return null;
  try {
    return await RouteRecorder.status();
  } catch (error) {
    return null;
  }
}

/**
 * Every reading the native recorder holds for a session, after a time (the app only)
 * @returns {Promise<Array>} positions, as watchLocation gives them
 */
export async function recordedReadings(sessionId, after = 0) {
  const status = await recorderStatus();
  if (!status || status.sessionId !== sessionId) return [];
  const all = [];
  for (let from = 0; ;) {
    const batch = await RouteRecorder.read({ from });
    all.push(...batch.points.filter(p => p.t > after).map(positionOf));
    from = batch.next;
    if (from >= batch.total) return all;
  }
}

// The activity is finished or discarded: forget its recorded route
export function clearRecorder() {
  if (isNative()) return RouteRecorder.clear().catch(() => {});
}

/**
 * Android: is the phone allowed to stop the app in the background to save battery? Samsung and some
 * other makers do, which can cut a recording short. Null elsewhere.
 * @returns {Promise<Object|null>} { batteryOptimized, manufacturer }
 */
export async function batteryStatus() {
  if (platform() !== 'android') return null;
  try {
    const { batteryOptimized, manufacturer } = await RouteRecorder.status();
    return { batteryOptimized, manufacturer };
  } catch (error) {
    return null;
  }
}

// Android: ask to let the app run in the background
export function openBatterySettings() {
  if (platform() === 'android') return RouteRecorder.openBatterySettings().catch(() => {});
}

// Location is off for the app in Settings: take the player there
export function openLocationSettings() {
  if (isNative()) return RouteRecorder.openSettings();
}
