/**
 * Name rules for nicknames and team names: the content rules (platform/content-rules.js) plus
 * the shape of a nickname.
 */

import { checkContent, isQuestionable } from '@questconquer/platform';

const NOT_ALLOWED = 'That name isn\'t allowed: no swearing, slurs or sexual names. Pick something else.';

const checkNameContent = checkContent;
const isQuestionableName = isQuestionable;

/**
 * Nicknames: 2 to 30 characters; letters (any language), numbers, spaces and - _ . '
 * @returns {Object} { valid, error? }
 */
function validateNickname(name) {
  const value = String(name || '').trim();
  if (value.length < 2) return { valid: false, error: 'Nicknames need at least 2 characters' };
  if (value.length > 30) return { valid: false, error: 'Nicknames can be up to 30 characters' };
  if (!/^[\p{L}\p{N} _.'-]+$/u.test(value)) return { valid: false, error: 'Use letters, numbers, spaces and - _ . \' only' };
  if (value.includes('@')) return { valid: false, error: 'Don\'t use an email address as a nickname' };
  if (!checkNameContent(value).ok) return { valid: false, error: NOT_ALLOWED };
  return { valid: true };
}

export { checkNameContent, validateNickname, isQuestionableName, NOT_ALLOWED };
