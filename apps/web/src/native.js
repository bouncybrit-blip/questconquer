/**
 * The iPhone app (and later Android): the same web app, running inside Capacitor. What works
 * differently there lives here, so the rest of the app only asks isNative() and calls these.
 *
 *   isNative()                     running in the app, not a browser
 *   openExternal(url)              in the app: Safari's in-app sheet; in a browser: a new tab
 *   nativeSignIn(firebase)         Google and Apple sign-in with the phone's own account screens
 *                                  (Google refuses sign-in inside an app's web view), returning a
 *                                  Firebase credential for the web SDK; null in a browser
 *   watchLocation(onReading, onError) → stop()
 *                                  GPS that keeps recording with the screen off or the app in the
 *                                  background (the app shows the blue location pill); in a browser,
 *                                  the page's own geolocation. Readings look like the browser's
 *                                  ({ coords: { latitude, longitude, accuracy, … }, timestamp })
 */

import { Capacitor, registerPlugin } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { FirebaseAuthentication } from '@capacitor-firebase/authentication';

const BackgroundGeolocation = registerPlugin('BackgroundGeolocation');

export const isNative = () => Capacitor.isNativePlatform();

export async function openExternal(url) {
  if (isNative()) return Browser.open({ url });
  window.open(url, '_blank', 'noopener');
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
    async apple() {
      const { credential } = await FirebaseAuthentication.signInWithApple({ skipNativeAuth: true });
      return new firebase.auth.OAuthProvider('apple.com').credential({ idToken: credential.idToken, rawNonce: credential.nonce });
    }
  };
}

/**
 * Follow the phone's position until stop() is called
 * @param {Function} onReading - (position) in the browser's GeolocationPosition shape
 * @param {Function} onError - ({ code, message }); code 1 = permission denied, as in the browser
 * @param {Object} options - { timeoutMs } how long the browser may take to produce a reading
 * @returns {Function} stop
 */
export function watchLocation(onReading, onError, { timeoutMs = 30000 } = {}) {
  if (!isNative()) {
    const id = navigator.geolocation.watchPosition(onReading, onError, { enableHighAccuracy: true, maximumAge: 0, timeout: timeoutMs });
    return () => navigator.geolocation.clearWatch(id);
  }
  let watcherId = null;
  let stopped = false;
  BackgroundGeolocation.addWatcher({
    // Shown while recording in the background (Android's notification; iOS shows the blue pill)
    backgroundTitle: 'Recording your route',
    backgroundMessage: 'QuestConquer is recording your activity.',
    requestPermissions: true,
    stale: false,
    distanceFilter: 0
  }, (location, error) => {
    if (error) {
      onError({ code: error.code === 'NOT_AUTHORIZED' ? 1 : 2, message: error.message || 'Location unavailable' });
      return;
    }
    onReading({
      coords: {
        latitude: location.latitude,
        longitude: location.longitude,
        accuracy: location.accuracy,
        altitude: location.altitude ?? null,
        altitudeAccuracy: location.altitudeAccuracy ?? null,
        speed: location.speed ?? null,
        heading: location.bearing ?? null
      },
      timestamp: location.time || Date.now()
    });
  }).then((id) => {
    watcherId = id;
    if (stopped) BackgroundGeolocation.removeWatcher({ id });
  });
  return () => {
    stopped = true;
    if (watcherId) BackgroundGeolocation.removeWatcher({ id: watcherId });
  };
}

// Location is off for the app in Settings: take the player there
export function openLocationSettings() {
  if (isNative()) return BackgroundGeolocation.openSettings();
}
