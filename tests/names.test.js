// Name rules for nicknames and team names: innuendo is fine, swearing, slurs and sexual names aren't.

import { test, expect } from 'vitest';
import { checkNameContent, validateNickname, validateTeamName } from '@questconquer/identity';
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
