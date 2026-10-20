// The private details vault: encrypted on the player's device; only their passphrase (or recovery
// code) opens it, and teammates can read only what was encrypted for them.

import { describe, test, expect, beforeAll } from 'vitest';
import { PrivateVault, ageFrom, shareValue } from '@questconquer/identity';

const FAST = { iterations: 1000 };   // the app uses 600,000

describe('the private details vault', () => {
  let pat;
  let kim;

  beforeAll(async () => {
    pat = await PrivateVault.createVault('pat', 'correct horse battery', FAST);
    kim = await PrivateVault.createVault('kim', 'kim passphrase 1', FAST);
  });

  test('a short passphrase is refused', async () => {
    await expect(PrivateVault.createVault('pat', 'short', FAST)).rejects.toThrow(/at least 8/);
  });

  test('the record holds no secrets: only ciphertext, salts and the public key', async () => {
    const text = JSON.stringify(pat.record);
    expect(text).not.toContain('correct horse');
    expect(text).not.toContain(pat.recoveryCode.replace(/-/g, ''));
    expect(pat.record.publicKey).toMatchObject({ kty: 'EC', crv: 'P-256' });
    expect(pat.record.publicKey.d).toBeUndefined();   // no private part
    expect(pat.recoveryCode).toMatch(/^[A-Z0-9]{5}(-[A-Z0-9]{5}){4}$/);
  });

  test('fields open with the passphrase or the recovery code, and nothing else', async () => {
    const box = await PrivateVault.sealFields('pat', pat.keys, { dateOfBirth: '1990-04-02', address: '1 High St' });
    expect(JSON.stringify(box)).not.toContain('High St');
    const byPassphrase = await PrivateVault.unlock('pat', pat.record, 'correct horse battery');
    expect(await PrivateVault.openFields('pat', byPassphrase, box)).toEqual({ dateOfBirth: '1990-04-02', address: '1 High St' });
    const byCode = await PrivateVault.unlockWithRecovery('pat', pat.record, pat.recoveryCode.toLowerCase().replace(/-/g, ' '));
    expect(await PrivateVault.openFields('pat', byCode, box)).toMatchObject({ address: '1 High St' });
    await expect(PrivateVault.unlock('pat', pat.record, 'wrong passphrase')).rejects.toThrow(/doesn't match/);
    // Bound to its owner: Pat's record or fields don't open as someone else's
    await expect(PrivateVault.unlock('kim', pat.record, 'correct horse battery')).rejects.toThrow();
    await expect(PrivateVault.openFields('kim', byPassphrase, box)).rejects.toThrow();
  });

  test('after a recovery the passphrase can be replaced; the details stay readable', async () => {
    const box = await PrivateVault.sealFields('pat', pat.keys, { phone: '0123' });
    const record = await PrivateVault.rewrapPassphrase('pat', pat.record, { recoveryCode: pat.recoveryCode }, 'a brand new one');
    await expect(PrivateVault.unlock('pat', record, 'correct horse battery')).rejects.toThrow();
    const keys = await PrivateVault.unlock('pat', record, 'a brand new one');
    expect(await PrivateVault.openFields('pat', keys, box)).toEqual({ phone: '0123' });
  });

  test('a share opens only for the teammate it was made for', async () => {
    const box = await PrivateVault.shareFor('pat', pat.keys, 'kim', kim.record.publicKey, { genderIdentity: 'non-binary' });
    expect(await PrivateVault.openShare('pat', 'kim', kim.keys, pat.record.publicKey, box)).toEqual({ genderIdentity: 'non-binary' });
    const lee = await PrivateVault.createVault('lee', 'lee passphrase 1', FAST);
    await expect(PrivateVault.openShare('pat', 'lee', lee.keys, pat.record.publicKey, box)).rejects.toThrow();
    await expect(PrivateVault.openShare('pat', 'kim', lee.keys, pat.record.publicKey, box)).rejects.toThrow();
  });

  test('age comes from the date of birth when there is one', () => {
    expect(ageFrom('2000-06-15', new Date('2026-06-14T12:00:00'))).toBe(25);
    expect(ageFrom('2000-06-15', new Date('2026-06-15T12:00:00'))).toBe(26);
    expect(ageFrom('not a date')).toBe(null);
    expect(shareValue('age', { dateOfBirth: '2000-06-15', age: '99' })).toMatch(/^\d+$/);
    expect(shareValue('age', { age: '40' })).toBe('40');
    expect(shareValue('address', {})).toBe(null);
  });
});
