/**
 * What testers are asked to check (feedback.html) and how organisers see the answers (admin
 * Feedback tab). Each item has an ID (kept stable: answers are stored by it), a label, a hint and,
 * if it doesn't apply everywhere, the platforms it's for. Add new functions here.
 */

const PLATFORMS = [
  { id: 'iphone-app', label: 'iPhone app' },
  { id: 'android-app', label: 'Android app' },
  { id: 'web-phone', label: 'Website on a phone' },
  { id: 'web-computer', label: 'Website on a computer' },
  { id: 'other', label: 'Other' }
];

const APPS = ['iphone-app', 'android-app'];

const FEEDBACK_GROUPS = [
  {
    title: 'Getting started',
    items: [
      { id: 'install', label: 'Installing the app', hint: 'From TestFlight or the Firebase App Tester email', platforms: APPS },
      { id: 'sign-in-google', label: 'Sign in with Google' },
      { id: 'sign-in-apple', label: 'Sign in with Apple', platforms: ['iphone-app'] },
      { id: 'sign-in-email', label: 'Create an account or sign in with email' },
      { id: 'password-reset', label: '"Forgot password?" email', hint: 'Only if you use email sign-in' },
      { id: 'nickname', label: 'Choosing a nickname', hint: 'Including being refused a rude one' }
    ]
  },
  {
    title: 'Recording an activity',
    items: [
      { id: 'location-permission', label: 'Allowing location access' },
      { id: 'battery-prompt', label: 'Battery question (let the app keep running)', hint: 'Shown on the first recording on Samsung and some other phones', platforms: ['android-app'] },
      { id: 'record-notification', label: '"Recording your route" notification while recording', platforms: ['android-app'] },
      { id: 'record-start', label: 'Starting a recording' },
      { id: 'record-route', label: 'Your route draws on the map as you go' },
      { id: 'record-screen-off', label: 'Recording with the phone locked or in a pocket', hint: 'Lock the phone for 15+ minutes, then check the whole route was kept', platforms: APPS },
      { id: 'record-page-open', label: 'Recording with the page kept open on screen', platforms: ['web-phone'] },
      { id: 'record-stop', label: 'The Stop button' },
      { id: 'claim-result', label: 'The result after stopping', hint: 'Land claimed, or a clear reason why not' },
      { id: 'claim-loop', label: 'Claiming land with a loop (3 km or more around)' },
      { id: 'claim-expansion', label: 'Expanding your land from its edge' },
      { id: 'resume', label: 'Unfinished activity after closing the app: Resume or Finish now' },
      { id: 'gpx-upload', label: 'Uploading a GPX file from Strava, Garmin or similar' }
    ]
  },
  {
    title: 'Map and rankings',
    items: [
      { id: 'map', label: 'The map loads and moves smoothly' },
      { id: 'map-land', label: 'Seeing your land and other players\' land' },
      { id: 'ranks', label: 'Rankings for players and teams' }
    ]
  },
  {
    title: 'Teams',
    items: [
      { id: 'team-create', label: 'Creating a team' },
      { id: 'team-join', label: 'Joining a team' },
      { id: 'team-invite', label: 'Inviting a player, and accepting an invite' },
      { id: 'team-captain', label: 'Captain tools: hand over, remove a member, dissolve' },
      { id: 'team-leave', label: 'Leaving a team' },
      { id: 'player-card', label: 'Tapping a teammate\'s name shows their profile' }
    ]
  },
  {
    title: 'Quests',
    items: [
      { id: 'quests-available', label: 'Seeing available quests and what they involve' },
      { id: 'quest-join', label: 'Joining a quest' },
      { id: 'quest-standings', label: 'Live standings for quests you\'re in' },
      { id: 'quest-results', label: 'Past results (hiding and showing them)' }
    ]
  },
  {
    title: 'Profile and privacy',
    items: [
      { id: 'profile-public', label: 'About me and pronouns' },
      { id: 'private-setup', label: 'Setting up private details (passphrase and recovery code)' },
      { id: 'private-unlock', label: 'Unlocking private details again (another device, or after signing out)' },
      { id: 'private-share', label: 'Sharing a private detail with teammates or all players' },
      { id: 'devices', label: 'Your devices list (rename, retire)' },
      { id: 'help', label: 'The Help tab and privacy policy' },
      { id: 'delete-account', label: 'Deleting an account', hint: 'Please only try this with a spare account!' }
    ]
  }
];

const FEEDBACK_ITEMS = FEEDBACK_GROUPS.flatMap(g => g.items.map(item => ({ ...item, group: g.title })));
const appliesTo = (item, platform) => !item.platforms || !platform || item.platforms.includes(platform);
const platformLabel = id => (PLATFORMS.find(p => p.id === id) || { label: id || '-' }).label;

export { PLATFORMS as FEEDBACK_PLATFORMS, FEEDBACK_GROUPS, FEEDBACK_ITEMS, appliesTo, platformLabel };
