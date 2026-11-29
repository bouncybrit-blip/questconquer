/**
 * Name rules for nicknames and team names: the content rules (platform/content-rules.js) plus
 * the shape of a nickname.
 */

import { checkContent, isQuestionable } from '@questconquer/platform';

const NOT_ALLOWED = 'That name isn\'t allowed: no swearing, slurs or sexual names. Pick something else.';

const MIXED_SCRIPTS = 'Use letters from one alphabet only: letters from different alphabets can look alike';

// The writing systems a nickname's letters come from. Numbers, spaces, punctuation and accents
// belong to none. Japanese (kanji with hiragana and katakana) and Korean (hanja with hangul)
// count as one each, since they're written that way
const SCRIPTS = ['Latin', 'Cyrillic', 'Greek', 'Armenian', 'Georgian', 'Hebrew', 'Arabic', 'Syriac', 'Thaana',
  'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala',
  'Thai', 'Lao', 'Tibetan', 'Myanmar', 'Khmer', 'Mongolian', 'Ethiopic', 'Cherokee', 'Canadian_Aboriginal',
  'Han', 'Hiragana', 'Katakana', 'Hangul', 'Bopomofo'];
const SCRIPT_RES = SCRIPTS.map(script => [script, new RegExp(`\\p{Script=${script}}`, 'u')]);
const EAST_ASIAN = { Han: 'CJK', Hiragana: 'CJK', Katakana: 'CJK', Hangul: 'CJK', Bopomofo: 'CJK' };

function scriptsOf(text) {
  const found = new Set();
  for (const ch of String(text || '')) {
    if (!/\p{L}/u.test(ch)) continue;
    const match = SCRIPT_RES.find(([, re]) => re.test(ch));
    const script = match ? match[0] : 'Other';
    found.add(EAST_ASIAN[script] || script);
  }
  return [...found];
}

const checkNameContent = checkContent;
const isQuestionableName = isQuestionable;

/**
 * Nicknames: 2 to 30 characters; letters (any language, one alphabet per name), numbers, spaces
 * and - _ . '. One alphabet, so a name can't mix in look-alike letters to pass as another
 * player's ("Jаson" with a Cyrillic а) or slip a rude word past the content rules, which also
 * read look-alike letters as Latin ones
 * @returns {Object} { valid, error? }
 */
function validateNickname(name) {
  const value = String(name || '').trim();
  if (value.length < 2) return { valid: false, error: 'Nicknames need at least 2 characters' };
  if (value.length > 30) return { valid: false, error: 'Nicknames can be up to 30 characters' };
  if (!/^[\p{L}\p{N} _.'-]+$/u.test(value)) return { valid: false, error: 'Use letters, numbers, spaces and - _ . \' only' };
  if (value.includes('@')) return { valid: false, error: 'Don\'t use an email address as a nickname' };
  if (scriptsOf(value).length > 1) return { valid: false, error: MIXED_SCRIPTS };
  if (!checkNameContent(value).ok) return { valid: false, error: NOT_ALLOWED };
  return { valid: true };
}

export { checkNameContent, validateNickname, isQuestionableName, scriptsOf, NOT_ALLOWED };
