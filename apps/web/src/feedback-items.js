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
      { id: 'record-category', label: 'Choosing what you\'re doing (walk, run, cycle…) before you start', hint: 'And the speed warning matching it if you go too fast' },
      { id: 'record-start', label: 'Starting a recording' },
      { id: 'record-route', label: 'Your route draws on the map as you go' },
      { id: 'record-screen-off', label: 'Recording with the phone locked or in a pocket', hint: 'Lock the phone for 15+ minutes, then check the whole route was kept', platforms: APPS },
      { id: 'record-page-open', label: 'Recording with the page kept open on screen', platforms: ['web-phone'] },
      { id: 'record-stop', label: 'The Stop button' },
      { id: 'claim-result', label: 'The result after stopping', hint: 'Takes about a minute. Land claimed, or a clear reason why not' },
      { id: 'claim-loop', label: 'Claiming land with a loop (3 km or more around)' },
      { id: 'claim-no-tail', label: 'The way to your first loop and home from your last isn\'t claimed', hint: 'Start from home, run to a loop and back: only the loop becomes land' },
      { id: 'claim-expansion', label: 'Expanding your land from its edge' },
      { id: 'claim-shared', label: 'Expanding a teammate\'s land (shared credit)', hint: 'Works even with no land of your own: half the area counts for you, half for them' },
      { id: 'resume', label: 'Unfinished activity after closing the app: Resume or Finish now' },
      { id: 'gpx-upload', label: 'Uploading a GPX file from Strava, Garmin or similar', hint: 'Including the kind of activity it picks (you can change it)' }
    ]
  },
  {
    title: 'Runoffs',
    items: [
      { id: 'runoff-start', label: 'A runoff starting', hint: 'You and a player from another team finish the same loop within a minute of each other' },
      { id: 'runoff-card', label: 'The runoff card on Play, and its orange outline on the map', hint: 'The event, the deadline and each player\'s best so far' },
      { id: 'runoff-result', label: 'The runoff result', hint: 'The prompt when you next open the game, and the land going to the winner' }
    ]
  },
  {
    title: 'Map and rankings',
    items: [
      { id: 'map', label: 'The map loads and moves smoothly' },
      { id: 'map-land', label: 'Seeing your land and other players\' land' },
      { id: 'land-popup', label: 'Tapping land: owner, team, date and shared credit' },
      { id: 'since-last-visit', label: '"Since your last visit": land won and lost, and who took it', hint: 'Shown when you open the game after land changed hands; try the "show" links' },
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
      { id: 'player-card', label: 'Tapping a teammate\'s name shows their profile' },
      { id: 'team-hatching', label: 'Telling teammates\' land apart on the map', hint: 'Each member\'s part has its own hatching; the Team page shows whose is whose' },
      { id: 'team-full', label: 'A full team (players per team limit)' },
      { id: 'team-inside-quests', label: 'Quests the captain sets inside the team', hint: 'When switched on: Team page → Set a quest for the team' }
    ]
  },
  {
    title: 'Quests',
    items: [
      { id: 'quests-available', label: 'Seeing available quests and what they involve' },
      { id: 'quest-rules', label: '"How this quest works": the rules in plain words before you join' },
      { id: 'quest-join', label: 'Joining a quest' },
      { id: 'quest-standings', label: 'Live standings for quests you\'re in' },
      { id: 'quest-loops', label: 'Loop count quests: going round a course, in one activity or several', hint: 'Pass the markers in order and return to the first; 3 loops one day and 1 the next makes 4' },
      { id: 'quest-flag', label: 'Capture the flag: holding a flag (holds longest, or holds last)' },
      { id: 'quest-results', label: 'Past results (hiding and showing them)' }
    ]
  },
  {
    title: 'Profile and privacy',
    items: [
      { id: 'patches', label: 'Earning patches, and your tapestry (the Tapestries tab and other players\' cards)', hint: 'First loop, a 3K or 5K loop, a quest; each patch has its own fabric; new ones also show in "Since your last visit"' },
      { id: 'team-patches', label: 'Your team\'s tapestry', hint: 'The team\'s first land, land milestones and team quests' },
      { id: 'profile-public', label: 'About me and pronouns' },
      { id: 'private-setup', label: 'Setting up private details (passphrase and recovery code)' },
      { id: 'private-unlock', label: 'Unlocking private details again (another device, or after signing out)' },
      { id: 'private-share', label: 'Sharing a private detail with teammates or all players' },
      { id: 'privacy-zones', label: 'Privacy zones (Profile → Location privacy)', hint: 'Draw one on the map by pressing and dragging; land you claim inside one shows only to you (dashed); it still counts in your total' },
      { id: 'questing-visibility', label: 'Choosing who sees you\'re out now', hint: 'Off by default: others only see how many are out' },
      { id: 'devices', label: 'Your devices list (rename, retire)' },
      { id: 'help', label: 'The Help tab (How to play, and the questions) and the privacy policy' },
      { id: 'delete-account', label: 'Deleting an account (bottom of Profile)', hint: 'Please only try this with a spare account!' }
    ]
  }
];

const FEEDBACK_ITEMS = FEEDBACK_GROUPS.flatMap(g => g.items.map(item => ({ ...item, group: g.title })));
const appliesTo = (item, platform) => !item.platforms || !platform || item.platforms.includes(platform);
const platformLabel = id => (PLATFORMS.find(p => p.id === id) || { label: id || '-' }).label;

export { PLATFORMS as FEEDBACK_PLATFORMS, FEEDBACK_GROUPS, FEEDBACK_ITEMS, appliesTo, platformLabel };
