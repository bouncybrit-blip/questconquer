/**
 * The page addresses the server accepts passkeys and Strava connections from (F14).
 *
 *   siteOrigins(project, { emulator })   → [origin]
 *
 * Always the project's own Firebase Hosting addresses. The local development addresses (Vite's dev
 * server and preview) only on the development project and in the emulator, so QA and the live game
 * never accept a passkey or Strava return address from someone's own machine.
 */

const DEV_PROJECTS = ['questconquer-dev'];
const LOCAL_ORIGINS = ['http://localhost:8000', 'http://localhost:4173'];

export function siteOrigins(project, { emulator = false } = {}) {
  const own = project ? [`https://${project}.web.app`, `https://${project}.firebaseapp.com`] : [];
  return emulator || DEV_PROJECTS.includes(project) ? [...own, ...LOCAL_ORIGINS] : own;
}
