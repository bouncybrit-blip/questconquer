/**
 * The page addresses the server accepts passkeys and Strava connections from (F14).
 *
 *   siteOrigins(project, { emulator })   → [origin]
 *
 * A project's own domain comes first (the live game: patchquest.site), so links the server sends
 * point at it; then the project's Firebase Hosting addresses. The local development addresses (Vite's
 * dev server and preview) only on the development project and in the emulator, so QA and the live game
 * never accept a passkey or Strava return address from someone's own machine.
 *
 * www.patchquest.site isn't listed: Hosting redirects it to patchquest.site, so no page runs there.
 */

const DEV_PROJECTS = ['questconquer-dev'];
const LOCAL_ORIGINS = ['http://localhost:8000', 'http://localhost:4173'];
const CUSTOM_DOMAINS = {
  'patchquest-97bb2': ['https://patchquest.site']
};

export function siteOrigins(project, { emulator = false } = {}) {
  const own = project ? [...(CUSTOM_DOMAINS[project] || []), `https://${project}.web.app`, `https://${project}.firebaseapp.com`] : [];
  return emulator || DEV_PROJECTS.includes(project) ? [...own, ...LOCAL_ORIGINS] : own;
}
