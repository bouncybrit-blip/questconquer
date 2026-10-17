/**
 * Name rules for nicknames and team names: no swearing, slurs or blatantly sexual names.
 * Innuendo is fine ("Moby Dick", "Nuts and Bolts", "Hard Climbers"); names like "big dick 69"
 * or "her tits are huge" are not. In between, cheeky but allowed names ("Big Balls of Fire",
 * "Big Bum Bags") are accepted and flagged as questionable, so organisers get an alert.
 *
 * How a name is judged:
 * 1. It's normalised: accents stripped, camelCase split ("BigDick" → "big dick"), look-alike
 *    characters mapped (1→i, 3→e, 4/@→a, 0→o, 5/$→s, 7→t, ph→f, v→u), stretched letters
 *    allowed ("fuuuck"), and separators ignored for spelled-out words ("f.u.c.k").
 * 2. BLOCKED words are never allowed: swearing, slurs and explicit sexual terms. Most are
 *    matched as whole words (so "Essex", "Scunthorpe", "Cumbria", "Titan", "Peacock" and
 *    "Analysts" are fine); a few that can't hide in ordinary words are matched anywhere.
 * 3. Body-part words that are also ordinary words are judged by their company:
 *    - "dick" (and pecker, schlong…) with any size or sex word, or 69: refused ("big dick 69")
 *    - two body-part words: refused ("Dick and Balls")
 *    - milder ones (balls, nuts, bum, butt, booty…) with a sex word, a possessive (my, her…) or
 *      69: refused ("my balls", "Kinky Balls"); with just a size word: allowed but questionable
 *      ("Big Balls of Fire", "Big Bum Bags")
 *    - on their own: fine ("Moby Dick", "Nuts and Bolts")
 *
 * Shared by the app (instant feedback) and the identity server (enforcement).
 * No list is perfect: organisers can still see every name on the admin page.
 */

// Matched as whole words (plurals included)
const BLOCKED_WORDS = [
  // swearing
  'shit', 'shits', 'shitty', 'bullshit', 'piss', 'pissed', 'bitch', 'bitches', 'wank', 'wanker', 'wanking', 'twat', 'bollocks',
  'arsehole', 'asshole', 'dickhead', 'prick', 'bastard', 'crap',
  // slurs
  'fag', 'fags', 'faggot', 'retard', 'retarded', 'spic', 'kike', 'chink', 'tranny', 'dyke', 'paki', 'wetback', 'gook',
  // sexual
  'sex', 'sexx', 'sexxx', 'sexy', 'xxx', 'tit', 'tits', 'titty', 'titties', 'boob', 'boobs', 'boobies', 'nipple', 'nipples', 'penis', 'vagina',
  'pussy', 'pussies', 'cock', 'cocks', 'dildo', 'dildos', 'porn', 'porno', 'nude', 'nudes', 'naked', 'orgasm', 'orgasms', 'cum', 'cums',
  'jizz', 'clit', 'clitoris', 'anal', 'anus', 'boner', 'boners', 'erection', 'milf', 'dilf', 'slut', 'sluts', 'slutty', 'whore', 'whores',
  'hooker', 'horny', 'sperm', 'semen', 'testicle', 'testicles', 'scrotum', 'ejaculate', 'fap', 'rape', 'rapist', 'pedo', 'paedo',
  'incest', 'bdsm', 'fetish', 'threesome', 'gangbang', 'bukkake', 'creampie', 'cumshot', 'blowjob', 'handjob', 'rimjob', 'jerkoff',
  'stripper', 'hentai', 'onlyfans', 'thot'
];

// Matched anywhere, even inside other words or run together ("fuckwit", "f u c k")
const BLOCKED_ANYWHERE = [
  'fuck', 'motherf', 'nigger', 'ballsdeep', 'nigga', 'faggot', 'blowjob', 'handjob', 'rimjob', 'cumshot', 'creampie', 'gangbang', 'bukkake',
  'dildo', 'masturbat', 'orgasm', 'titties', 'boobies', 'pussies', 'porno', 'pornhub', 'xvideos', 'onlyfans', 'jerkoff', 'jackoff', 'tittyfuck'
];

// Matched at the start or end of a word ("cuntface", "dumbcunt"), but not inside one ("Scunthorpe")
const BLOCKED_AFFIX = ['cunt', 'cunts'];

// Body-part words that are also ordinary words: judged by the words around them
const STRONG_PARTS = ['dick', 'dicks', 'pecker', 'schlong', 'wiener', 'weiner'];
const MILD_PARTS = ['balls', 'nuts', 'ass', 'arse', 'butt', 'booty', 'bum', 'melons', 'jugs', 'knockers'];
const SUGGESTIVE = [...STRONG_PARTS, ...MILD_PARTS];

// Size and state words: with a mild body-part word the name is questionable, not refused
const WEAK_CONTEXT = [
  'big', 'bigger', 'biggest', 'huge', 'massive', 'giant', 'enormous', 'monster', 'great', 'fat', 'hard', 'harder', 'rock', 'wet', 'thick',
  'long', 'deep', 'hot', 'juicy', 'tight', 'are', 'is'
];
// Sex words and possessives: with any body-part word the name is refused
const STRONG_CONTEXT = [
  'sexy', 'naughty', 'dirty', 'kinky', 'suck', 'sucks', 'sucking', 'sucker', 'lick', 'licks', 'licking', 'eat', 'eats', 'eating', 'ride',
  'rides', 'riding', 'bang', 'bangs', 'banging', 'screw', 'screwing', 'spread', 'stroke', 'stroking', 'grab', 'grabbing', 'touch',
  'touching', 'show', 'shows', 'flash', 'flashing', 'swallow', 'blow', 'blows', 'my', 'her', 'his', 'your', 'ur', 'mine', 'wanna', 'want',
  'love', 'loves', 'nice'
];
const CONTEXT = [...WEAK_CONTEXT, ...STRONG_CONTEXT];
const SEX_NUMBERS = ['69', '6969', '8008', '80085', '5318008', '58008'];

const LOOKALIKES = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '!': 'i', '|': 'i', '+': 't', '€': 'e', '£': 'l' };

// A term as a pattern: each letter may be stretched ("fuuuck"); a doubled letter must stay doubled
function termPattern(term) {
  let out = '';
  for (let i = 0; i < term.length; i++) {
    const c = term[i];
    if (c === term[i + 1]) {
      out += `${c}${c}+`;
      i++;
    } else {
      out += `${c}+`;
    }
  }
  return out;
}

// Plurals, including the "z" spelling ("titz", "boobz")
const wordRegex = words => new RegExp(`^(?:${words.map(termPattern).join('|')})(?:e?[sz]+)?$`);
const BLOCKED_WORD_RE = wordRegex(BLOCKED_WORDS);
const STRONG_PART_RE = wordRegex(STRONG_PARTS);
const MILD_PART_RE = wordRegex(MILD_PARTS);
const WEAK_CONTEXT_RE = new RegExp(`^(?:${WEAK_CONTEXT.join('|')})$`);
const STRONG_CONTEXT_RE = new RegExp(`^(?:${STRONG_CONTEXT.join('|')})$`);
const ANYWHERE_RE = new RegExp(BLOCKED_ANYWHERE.map(termPattern).join('|'));
const AFFIX_RE = new RegExp(`^(?:${BLOCKED_AFFIX.map(termPattern).join('|')})|(?:${BLOCKED_AFFIX.map(termPattern).join('|')})$`);
// Run-together phrases inside one word, like "bigdick", "mytits" or "ballsdeep"
const PHRASE_CONTEXT = CONTEXT.filter(w => w.length > 2 || ['my', 'ur'].includes(w)).map(termPattern).join('|');
const PHRASE_PARTS = SUGGESTIVE.map(termPattern).join('|');
const phrase = (context, parts) => new RegExp(`(?:${context})(?:${parts})(?:e?[sz]+)?$|^(?:${parts})(?:${context})`);
const PHRASE_RE = phrase(PHRASE_CONTEXT, PHRASE_PARTS);
// Run together with only a size word and a mild body-part word ("bigbum"): questionable, not refused
const MILD_PHRASE_RE = phrase(WEAK_CONTEXT.filter(w => w.length > 2).map(termPattern).join('|'), MILD_PARTS.map(termPattern).join('|'));

// The ways of reading a name: whole words, and letters only
function readings(name) {
  const plain = String(name || '').normalize('NFKD').replace(/[̀-ͯ]/g, '');
  const lower = plain.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  // Numbers that stand on their own or trail a word ("69", "dick69"), before digits are read as letters
  const numbers = lower.match(/\d+/g) || [];
  const variants = new Set();
  const base = lower.replace(/[0134578@$!|+€£]/g, c => LOOKALIKES[c] || c);
  variants.add(base);
  variants.add(base.replace(/ph/g, 'f'));
  variants.add(base.replace(/v/g, 'u'));
  return [...variants].map(v => ({
    words: v.split(/[^a-z]+/).filter(Boolean),
    letters: v.replace(/[^a-z]/g, ''),
    numbers
  }));
}

/**
 * @returns {Object} { ok: true, questionable?: true } or { ok: false, reason }
 *   questionable: allowed, but cheeky enough that organisers should know about it
 */
function checkNameContent(name) {
  let questionable = false;
  for (const { words, letters, numbers } of readings(name)) {
    if (words.some(w => BLOCKED_WORD_RE.test(w))) return { ok: false, reason: 'blocked-word' };
    if (ANYWHERE_RE.test(letters)) return { ok: false, reason: 'blocked-word' };
    if (words.some(w => AFFIX_RE.test(w))) return { ok: false, reason: 'blocked-word' };
    // Single letters spelling a word out ("f u c k", "s.e.x machine")
    for (const run of words.join(' ').match(/(?:\b[a-z]\b ?){3,}/g) || []) {
      const spelled = run.replace(/ /g, '');
      if (BLOCKED_WORD_RE.test(spelled) || ANYWHERE_RE.test(spelled)) return { ok: false, reason: 'blocked-word' };
    }

    const strongParts = words.filter(w => STRONG_PART_RE.test(w)).length;
    const mildParts = words.filter(w => MILD_PART_RE.test(w)).length;
    const weak = words.filter(w => WEAK_CONTEXT_RE.test(w)).length;
    const strong = words.filter(w => STRONG_CONTEXT_RE.test(w)).length + numbers.filter(n => SEX_NUMBERS.includes(n)).length;
    if (strongParts + mildParts >= 2) return { ok: false, reason: 'sexual' };
    if (strongParts && (weak || strong)) return { ok: false, reason: 'sexual' };
    if (mildParts && strong) return { ok: false, reason: 'sexual' };
    if (mildParts && weak) questionable = true;
    for (const w of words) {
      if (MILD_PHRASE_RE.test(w)) questionable = true;
      else if (PHRASE_RE.test(w)) return { ok: false, reason: 'sexual' };
    }
  }
  return questionable ? { ok: true, questionable: true } : { ok: true };
}

const NOT_ALLOWED = 'That name isn\'t allowed: no swearing, slurs or sexual names. Pick something else.';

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

// Allowed, but worth an organiser's look
function isQuestionableName(name) {
  return Boolean(checkNameContent(name).questionable);
}

export { checkNameContent, validateNickname, isQuestionableName, NOT_ALLOWED };
