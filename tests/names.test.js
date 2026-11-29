// Name rules for nicknames and team names: innuendo is fine, swearing, slurs and sexual names aren't.

import { test, expect } from 'vitest';
import { checkNameContent, validateNickname, validateTeamName, scriptsOf } from '@questconquer/identity';
import { QuestRules } from '@questconquer/quest-engine';

const allowed = [
  'Moby Dick', 'Dick Turpin', 'Dickens Fans', 'Dickinson', 'Essex Runners', 'Sussex', 'Middlesex Milers', 'Scunthorpe United', 'Peacock Pacers',
  'Cockburn Crew', 'Cocktail Club', 'Penistone Pacers', 'Hancock', 'Assassins', 'Classy Walkers', 'Assessment Crew', 'Ambassadors', 'Arsenal Fans',
  'Nuts and Bolts', 'Tough Nuts', 'Nutshell Ninjas', 'Hard Climbers', 'Hard Rock Hikers', 'Big Ben', 'Route 69', 'Team 69ers', 'Kick Ass Runners',
  'Butterfly', 'My Butterfly', 'Buttercup', 'Butte Hikers', 'Bigbuttons', 'Cumbria Crew', 'Analysts', 'Titan', 'Hot Shots', 'Hot Rod', 'Hotspur',
  'Wet Weather Walkers', 'Long Distance', 'Deep Woods', 'Shiitake', 'Fukushima', 'Therapist Trail', 'Sextant Navigators', 'Bum Bag Brigade',
  'Longbottom', 'Massive Attack', 'Tightrope Walkers', 'Grassy Knoll', 'Uranus Explorers', 'Night Owl', 'Speedy', 'Red Runners'
];

const refused = [
  'big dick 69', 'her tits are huge', 'B1g D1ck', 'BigDick69', 'Dick 69', 'Big Dicks', 'Suck My Dick', 'mydick', 'Dick and Balls',
  'my balls', 'ballsdeep', 'balls deep', 'Kinky Balls', 'Nice Ass', 'Grab her butt', 'Suck my nuts', 'b00bs', '80085', 'Tits McGee',
  'f u c k', 'S.e.x Machine', 'Fvck yeah', 'phuck', 'fuuuuck', 'FuckWit', 'motherfucker', 'cunts united', 'Sh1t Happens', 'bitches',
  'Pussy Patrol', 'Wet Pussy', 'Sexy Walkers', 'XXX Runners', 'Porn Stars', 'Milf Hunters', 'Nude Runners', 'Slut Walk', 'Horny Hikers',
  'Cum Together', 'Anal Probe', 'B1g T1tz', 'boobz', 'Nice Buttz'
];

// Cheeky but allowed: accepted, and flagged for organisers
const questionable = ['Big Balls of Fire', 'Big Bum Bags', 'Huge Balls', 'Big Booty Judy', 'Hard Nuts', 'Great Balls of Fire', 'BigBum Brigade'];

test('ordinary names and innuendo are allowed, and not flagged', () => {
  expect(allowed.filter(name => !checkNameContent(name).ok)).toEqual([]);
  expect(allowed.filter(name => checkNameContent(name).questionable)).toEqual([]);
});

test('cheeky names are allowed but flagged as questionable', () => {
  expect(questionable.filter(name => !(checkNameContent(name).ok && checkNameContent(name).questionable))).toEqual([]);
});

test('swearing, slurs and sexual names are refused, however they are spelled', () => {
  expect(refused.filter(name => checkNameContent(name).ok)).toEqual([]);
});

test('nicknames: length, characters, no email addresses, and the content rules', () => {
  expect(validateNickname('Jo').valid).toBe(true);
  expect(validateNickname('José Ñandú').valid).toBe(true);
  expect(validateNickname("O'Brien-Smith").valid).toBe(true);
  expect(validateNickname('x').valid).toBe(false);
  expect(validateNickname('a'.repeat(31)).valid).toBe(false);
  expect(validateNickname('jo@example.com').valid).toBe(false);
  expect(validateNickname('Speedy 🏃').valid).toBe(false);
  expect(validateNickname('big dick 69').error).toMatch(/isn't allowed/);
});

// Letters from other alphabets that look like Latin ones (security assessment F9): written here
// with escapes, since they look the same as the Latin letters on screen
const lookalikeNames = {
  'a Cyrillic і in a Latin word': 'Big D\u0456ck',
  'a Greek ο in a Latin word': 'C\u03bfck',
  'a word all in Cyrillic, after a Latin one': 'Big \u0501\u0456\u0441\u043a',
  'a name all in Cyrillic (ԁісk 69)': '\u0501\u0456\u0441\u043a 69',
  'a name all in Cyrillic (сосk)': '\u0441\u043e\u0441\u043a',
  'a name all in Cyrillic (ѕех)': '\u0455\u0435\u0445',
  'Latin\'s own dotless ı': 'Big D\u0131ck',
  'capital Cyrillic and Greek letters': 'BIG \u0421\u039f\u0421\u041a',
  'small capitals (ʙɪɢ ᴅɪᴄᴋ)': '\u0299\u026a\u0262 \u1d05\u026a\u1d04\u1d0b'
};

test('look-alike letters from other alphabets don\'t get rude names past the content rules', () => {
  for (const [label, name] of Object.entries(lookalikeNames)) {
    expect(checkNameContent(name).ok, label).toBe(false);
    expect(validateNickname(name).valid, label).toBe(false);
  }
  // Read as Latin, a look-alike name is judged exactly as its Latin spelling: a lone "Dick" is a
  // name (Dick Turpin), so a lone Cyrillic "ԁісk" is too
  expect(checkNameContent('\u0501\u0456\u0441\u043a')).toEqual(checkNameContent('Dick'));
  expect(checkNameContent('Big \u0412\u0430\u029f\u029f\u0455 of Fire')).toEqual({ ok: true, questionable: true });
});

test('nicknames use one alphabet: no look-alike letters to pass as another player', () => {
  // Not rude, but a Cyrillic а makes it look like someone else's "Jason"
  expect(validateNickname('J\u0430son')).toEqual({ valid: false, error: expect.stringMatching(/one alphabet/) });
  expect(scriptsOf('J\u0430son').sort()).toEqual(['Cyrillic', 'Latin']);
  expect(validateNickname('Sergey \u0421\u0435\u0440\u0433\u0435\u0439').valid).toBe(false);
  // Real names in one alphabet are fine, with accents, numbers and punctuation
  for (const name of ['Zoë', 'José Ñandú', 'Łukasz', 'Søren', 'Đorđe', '\u0421\u0435\u0440\u0433\u0435\u0439',
    '\u041d\u0430\u0442\u0430\u0448\u0430 2', '\u039d\u03af\u03ba\u03bf\u03c2', '\u0391\u03bb\u03ad\u03be\u03b1\u03bd\u03b4\u03c1\u03bf\u03c2',
    '\u0531\u0580\u0561\u0574', '\u674e\u660e', '\u05d3\u05d5\u05d3', 'Runner_42']) {
    expect(validateNickname(name), name).toEqual({ valid: true });
  }
  // Japanese and Korean names mix their own scripts: still one writing system each
  expect(validateNickname('\u3084\u307e\u3060\u592a\u90ce').valid).toBe(true);   // やまだ太郎
  expect(validateNickname('\u30b5\u30af\u30e9\u82b1\u5b50').valid).toBe(true);   // サクラ花子
  expect(validateNickname('\uae40\u6c11\uc218').valid).toBe(true);                // 김民수
});

test('team names follow the same content rules', () => {
  expect(validateTeamName('Red Runners').valid).toBe(true);
  expect(validateTeamName('Big Dick Energy').valid).toBe(false);
  expect(validateTeamName('Tits Out').valid).toBe(false);
});

test('quest titles and descriptions follow the same wording rules', () => {
  const quest = extra => ({ id: 'q', metric: 'distance', goal: { kind: 'leaderboard' }, startsAt: 1, endsAt: 2, ...extra });
  expect(QuestRules.validate(quest({ title: 'Take the titties' }))).toContain("The title isn't allowed: no swearing, slurs or sexual wording");
  expect(QuestRules.validate(quest({ title: 'Weekend walk', description: 'Walk your fucking socks off' }))).toContain("The description isn't allowed: no swearing, slurs or sexual wording");
  expect(QuestRules.validate(quest({ title: 'Great Balls of Fire 5k', description: 'Run hard' }))).toEqual([]);
});
