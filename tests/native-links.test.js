// The site files that tie the phone apps to the game's domain (native passkeys on patchquest.site):
// Apple reads /.well-known/apple-app-site-association from the site, so Hosting must serve it as JSON

import { describe, test, expect } from 'vitest';
import fs from 'node:fs';

const read = path => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('apple-app-site-association', () => {
  test('lists the iPhone app (Team ID + bundle ID) for passkeys', () => {
    const file = JSON.parse(read('apps/web/public/.well-known/apple-app-site-association'));
    expect(file.webcredentials.apps).toEqual(['4R83VKXPPV.net.thekellysite.questconquer']);
  });

  test('Hosting publishes .well-known (dotfiles are not ignored) and serves the file as JSON', () => {
    const { hosting } = JSON.parse(read('firebase.json'));
    expect(hosting.ignore).not.toContain('**/.*');
    const rule = hosting.headers.find(h => h.source === '/.well-known/apple-app-site-association');
    expect(rule.headers).toContainEqual({ key: 'Content-Type', value: 'application/json' });
  });
});
