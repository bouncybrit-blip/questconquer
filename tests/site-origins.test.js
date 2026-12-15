// F14: local development addresses are accepted on the development project only, never on QA or
// the live game (passkeys and Strava connections check the page's address against this list)

import { describe, test, expect } from 'vitest';
import { siteOrigins } from '../functions/src/site-origins.js';

describe('the site addresses the server accepts', () => {
  test('QA: only its own addresses', () => {
    const project = 'territory-conquest-a668b';
    expect(siteOrigins(project)).toEqual([`https://${project}.web.app`, `https://${project}.firebaseapp.com`]);
  });

  test('the live game: patchquest.site first (links point at it), then its Firebase addresses, never localhost', () => {
    const origins = siteOrigins('patchquest-97bb2');
    expect(origins).toEqual(['https://patchquest.site', 'https://patchquest-97bb2.web.app', 'https://patchquest-97bb2.firebaseapp.com']);
    expect(origins.some(o => o.includes('localhost'))).toBe(false);
  });

  test('the development project and the emulator also accept local development', () => {
    expect(siteOrigins('questconquer-dev')).toContain('http://localhost:8000');
    expect(siteOrigins('questconquer-dev')).toContain('https://questconquer-dev.web.app');
    expect(siteOrigins('territory-conquest-a668b', { emulator: true })).toContain('http://localhost:4173');
  });

  test('without a project name: nothing but local in the emulator', () => {
    expect(siteOrigins('')).toEqual([]);
  });
});
