/**
 * The player profile's fields, shared by the app and the server.
 *
 * - PUBLIC_FIELDS: what anyone signed in can see on a player's profile. Set through the identity
 *   API (profile.setPublic), checked against the wording rules.
 * - ACCOUNT_FIELDS: what the game needs to work (from the sign-in account). Kept encrypted with the
 *   game's KMS key: organisers can reveal them only with a passkey check and a stated reason.
 * - PRIVATE_FIELDS: personal details the player chooses to add. Encrypted on the player's device
 *   with their passphrase (private-vault.js): no organiser, and not the server, can read them.
 *   Each can be shared with teammates (encrypted for each teammate) or all players (public).
 *
 * To add a private field later, add it to PRIVATE_FIELDS: storage, sharing and the profile page
 * follow from this list.
 */

const PUBLIC_FIELDS = [
  { key: 'description', label: 'About me', type: 'textarea', max: 300 },
  { key: 'pronouns', label: 'Pronouns', type: 'text', max: 30 }
];

const ACCOUNT_FIELDS = [
  { key: 'email', label: 'Email' },
  { key: 'emailVerified', label: 'Email verified' },
  { key: 'realName', label: 'Real name' },
  { key: 'provider', label: 'Sign-in method' }
];

const PRIVATE_FIELDS = [
  { key: 'dateOfBirth', label: 'Date of birth', type: 'date', max: 10 },
  { key: 'age', label: 'Age', type: 'number', max: 3, hint: 'Worked out from your date of birth if you give one' },
  { key: 'genderIdentity', label: 'Gender identity', type: 'text', max: 60 },
  { key: 'address', label: 'Address', type: 'textarea', max: 300 },
  { key: 'phone', label: 'Phone', type: 'tel', max: 30 }
];

const SHARE_LEVELS = ['private', 'team', 'players'];
const SHARE_LABELS = { private: 'Only me', team: 'My teammates', players: 'All players' };

const privateField = key => PRIVATE_FIELDS.find(f => f.key === key) || null;

// Whole years between a date of birth (YYYY-MM-DD) and now, or null
function ageFrom(dateOfBirth, now = new Date()) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateOfBirth || ''));
  if (!match) return null;
  const [, y, m, d] = match.map(Number);
  let age = now.getFullYear() - y;
  if (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d)) age -= 1;
  return age >= 0 && age < 130 ? age : null;
}

/**
 * A private field's value as it would be shared (age from the date of birth if there is one)
 * @returns {string|null}
 */
function shareValue(key, fields) {
  if (key === 'age') {
    const derived = ageFrom(fields.dateOfBirth);
    if (derived != null) return String(derived);
  }
  const value = fields[key];
  return value == null || value === '' ? null : String(value).slice(0, (privateField(key) || { max: 300 }).max);
}

export { PUBLIC_FIELDS, ACCOUNT_FIELDS, PRIVATE_FIELDS, SHARE_LEVELS, SHARE_LABELS, privateField, ageFrom, shareValue };
