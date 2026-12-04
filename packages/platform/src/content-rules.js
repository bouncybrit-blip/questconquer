/**
 * Content rules for anything players see that someone typed: nicknames, team names, quest titles
 * and descriptions. No swearing, slurs or blatantly sexual wording.
 * Innuendo is fine ("Moby Dick", "Nuts and Bolts", "Hard Climbers"); names like "big dick 69"
 * or "her tits are huge" are not. In between, cheeky but allowed names ("Big Balls of Fire",
 * "Big Bum Bags") are accepted and flagged as questionable, so organisers get an alert.
 *
 * How a name is judged:
 * 1. It's normalised: accents stripped, letters from other alphabets that look like Latin ones
 *    read as those (Cyrillic "ԁісk", Greek "сοck", Latin's own dotless "ı"; LETTER_LOOKALIKES),
 *    camelCase split ("BigDick" → "big dick"), look-alike characters mapped (1→i, 3→e, 4/@→a,
 *    0→o, 5/$→s, 7→t, ph→f, v→u), stretched letters allowed ("fuuuck"), and separators ignored
 *    for spelled-out words ("f.u.c.k").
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
 * Shared by the apps (instant feedback) and the server (enforcement).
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

// Letters that look like Latin ones, read as those (after accents are stripped, so "ё" is "е").
// The common ones from Unicode's confusables list (UTS #39) for Cyrillic, Greek, Armenian and
// Latin's own variants, plus a few that only look alike in lower case, since this is about
// rude words rather than exact look-alikes. Full-width and styled letters are already folded
// by the normalisation (NFKD)
const LETTER_LOOKALIKES = {
  // Cyrillic
  а: 'a', в: 'b', е: 'e', і: 'i', ј: 'j', к: 'k', м: 'm', о: 'o', п: 'n', р: 'p', с: 'c', т: 't', у: 'y', х: 'x',
  ѕ: 's', ԁ: 'd', һ: 'h', ӏ: 'i', ԛ: 'q', ԝ: 'w', ү: 'y', ь: 'b',
  А: 'A', В: 'B', Е: 'E', І: 'I', Ј: 'J', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', У: 'Y', Х: 'X',
  Ѕ: 'S', Ԁ: 'D', Һ: 'H', Ӏ: 'I', Ԛ: 'Q', Ԝ: 'W', Ү: 'Y',
  // Greek
  α: 'a', β: 'b', γ: 'y', ε: 'e', η: 'n', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', ς: 's', τ: 't', υ: 'u', χ: 'x', ω: 'w',
  Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X',
  // Armenian
  օ: 'o', ս: 'u', հ: 'h', ո: 'n', ց: 'g',
  // Latin's own: dotless i and j, IPA letters, small capitals, letters accents don't come off
  ı: 'i', ȷ: 'j', ɑ: 'a', ɡ: 'g', ɩ: 'i', ɪ: 'i', ʟ: 'l', ɴ: 'n', ʀ: 'r', ʏ: 'y', ɔ: 'c', ɛ: 'e',
  ᴀ: 'a', ʙ: 'b', ᴄ: 'c', ᴅ: 'd', ᴇ: 'e', ꜰ: 'f', ɢ: 'g', ʜ: 'h', ᴊ: 'j', ᴋ: 'k', ᴍ: 'm', ᴏ: 'o', ᴘ: 'p', ꜱ: 's',
  ᴛ: 't', ᴜ: 'u', ᴠ: 'v', ᴡ: 'w', ᴢ: 'z',
  ł: 'l', Ł: 'L', ø: 'o', Ø: 'O', đ: 'd', Đ: 'D', ħ: 'h', Ħ: 'H', ŧ: 't', Ŧ: 'T', ƅ: 'b', ƈ: 'c', ɗ: 'd', ƙ: 'k'
};
const LETTER_LOOKALIKE_RE = new RegExp(`[${Object.keys(LETTER_LOOKALIKES).join('')}]`, 'gu');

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
  const plain = String(name || '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(LETTER_LOOKALIKE_RE, c => LETTER_LOOKALIKES[c]);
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
function checkContent(name) {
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

const NOT_ALLOWED = 'That isn\'t allowed: no swearing, slurs or sexual wording. Pick something else.';

// Allowed, but worth an organiser's look
function isQuestionable(text) {
  return Boolean(checkContent(text).questionable);
}

export { checkContent, isQuestionable, NOT_ALLOWED };
