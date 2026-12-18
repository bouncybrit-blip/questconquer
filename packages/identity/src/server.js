/**
 * Identity service (server): player profiles, teams, captains, invitations and roles.
 *
 * API identity v1 (operations, all for signed-in players):
 *   team.create { name, joinPolicy }     → { teamId }      the creator becomes captain
 *   team.join { teamId }                 → { teamId }      open teams, or invite-only teams you're invited to;
 *                                         a full team (settings/game.maxTeamSize, default 10) takes no one else,
 *                                         by joining, invitation or accepting one
 *   team.leave {}                        → { teamId: null } a lone captain leaving dissolves the team
 *   team.invite { toUserId }             → { invited }     captain only
 *   team.cancelInvite { inviteId }       → { cancelled }   captain (or whoever sent it)
 *   team.respond { inviteId, accept }    → { teamId }
 *   team.remove { userId }               → { removed }     captain only
 *   team.makeCaptain { userId }          → { captainId }   captain only
 *   team.setPolicy { joinPolicy }        → { joinPolicy }  captain only: 'open' | 'invite'
 *   team.dissolve {}                     → { dissolved }   captain only; history (land, points) is kept
 *   team.adminCreate { name, joinPolicy, captainId? } → { teamId }   organisers; without a captain, the
 *                                         first player to join becomes captain
 *   team.adminDissolve { teamId, reason } → { dissolved }  organisers
 *   team.adminSetPaid { teamId, paid, reason } → { paid }   organisers: the team gets paid features
 *
 * Questionable (cheeky but allowed) nicknames and team names raise an alert for organisers.
 *
 *   profile.checkIn {}                   → { nicknameNeeded, previousVisitAt }  on every sign-in (and app open):
 *                                         previousVisitAt is when the player last checked in (visits/{uid},
 *                                         server only), for "what changed since you last played"; records the account's
 *                                         email and real name in the encrypted private profile; clears a
 *                                         nickname that is the real name or breaks the name rules
 *   profile.setZip { zip }               → { joined }   the player's zip code, sealed in identityPrivate.zip. A new
 *                                         account (held in signupHolds, or with no players record yet: checked in
 *                                         or not) is signing up until it gives one: refused (details.reason
 *                                         'area-not-open') when sign-ups are limited to areas
 *                                         (settings/game.signupLimit.areaIds) without it. Until then every other
 *                                         operation refuses it ('signup-needed') except checkIn, account.status,
 *                                         profile.delete and pii myData.download. Anyone else changes theirs,
 *                                         and keeps playing whatever it is
 *   area.save { areaId?, name, zips } → { areaId } / area.remove { areaId }   settings admins: areas, named
 *                                         sets of zip codes (areas/{id}), for who can sign up and, through
 *                                         admins/{uid}.areaIds (organiser.set), where a quest admin can set up quests
 *   profile.setNickname { name }         → { name }   checked against the name rules (names.js)
 *   profile.setPublic { description, pronouns } → { … }   the public profile, checked against the wording rules
 *   profile.share { field, value }       → { field, shared }   a private detail the player shares with all
 *                                         players (value null to stop). Details kept private or shared
 *                                         with teammates never come here: they're encrypted on the
 *                                         player's device (private-vault.js, privateProfiles and
 *                                         teamShares). The server only removes a player's teammate shares
 *                                         when they change team, and tells organisers which details exist
 *   privacy.zones {} / privacy.setZones { zones: [{ lat, lng, radiusM, label }] } → { zones }   the player's
 *                                         privacy zones (privacy.js): land claimed inside them counts but
 *                                         is never shown to other players. Stored where only the server can
 *                                         read them (privacyZones); the audit log records only how many
 *   presence.update { active, mode, startedAt } → {}   "questing now", every minute while recording.
 *                                         Shown by name only as the player chooses (presence/{uid}, read
 *                                         per the database rules); everyone else only sees how many are out
 *                                         (stats/questing, with an anonymous key per activity)
 *   presence.setVisibility { visibility } → { visibility }   'nobody' (default) | 'team' | 'everyone'
 *   profile.delete { confirm: 'DELETE' } → { deleted }   the player deletes their account (App Store rule
 *                                         5.1.1(v)): needs a sign-in in the last 10 minutes; captains hand
 *                                         over first; organisers have their rights removed first. Everything
 *                                         of theirs goes: other engines remove their part through
 *                                         onAccountDelete hooks; their audit events keep only a
 *                                         summary and the server's copy of their key is destroyed
 *                                         (audit.forgetPlayer); the sign-in account itself goes last
 *
 * Passkeys and step-up (organisers): a passkey is a second proof, on the organiser's device, that
 * it's really them, so a stolen password or session alone can't use organiser tools.
 * - An organiser session: every organiser tool (alerts, the audit log, creating or dissolving teams,
 *   and, through the database rules, quest and settings edits) needs a passkey check in the last
 *   30 minutes, from the same sign-in (stepUp purpose 'organiser' → organiserSessions/{uid}).
 * - Revealing personal data asks for the passkey again, each time (purpose 'pii').
 * - The first passkey can only be added while a project owner has opened enrolment for that
 *   organiser (admins/{uid}.passkeyEnrolUntil, set by scripts/open-passkey-enrolment.mjs), so a
 *   stolen password can't add its own.
 *   organiser.status {}                  → { admin, hasPasskey, canEnrol, session: { expiresAt } | null }
 *   passkey.list {}                      → { passkeys: [{ id, label, createdAt, lastUsedAt }] }
 *   passkey.registerOptions { grantId? } → { challengeId, options }  the first passkey needs open enrolment and a
 *                                          sign-in in the last 10 minutes; more need a step-up grant
 *   passkey.register { challengeId, response, label } → { id }
 *   passkey.remove { id, grantId }       → { removed }
 *   stepUp.options { purpose, target? }  → { challengeId, options }   purposes 'pii', 'passkey', 'organiser',
 *                                          and, for one player (target: their ID), 'review' and 'account'
 *   stepUp.verify { challengeId, response, purpose } → { grantId, expiresAt }   a grant for 5 minutes
 *                                          ('organiser': a session for 30 minutes)
 *
 * Where the project runs Identity Engine (engineStepUp; functions/src/identity-engine-grants.js),
 * organisers' passkeys are the engine's: one place holds them, anchors them on its ledger and
 * removes them. The game keeps no key, only which of the organiser's engine passkeys an enrolment
 * approved (admins/{uid}.enginePasskeys). On the game's site:
 *   stepUp.redeem { grantId, purpose, target? } → { grantId, expiresAt }   the engine's grant for this
 *                                          purpose (made on the engine's own page from this same
 *                                          sign-in, with an approved passkey) becomes the game's grant
 *                                          or organiser session, exactly as stepUp.verify makes them
 *   passkey.adopt { grantId } → { id, session: { expiresAt } }   approves the engine passkey that made
 *                                          grantId (purpose 'organiser') for organiser tools, and opens
 *                                          them: while enrolment is open and within 10 minutes of
 *                                          signing in (as a first passkey always was), or for a new
 *                                          passkey whose adding one already approved agreed to (the
 *                                          engine's record of the grant: approvedBy)
 *   passkey.list / passkey.remove          the approved engine passkeys; removing one withdraws its
 *                                          approval (the engine keeps it for signing in)
 *   passkey.registerOptions / register, stepUp.options / verify   refused there (reason 'identity-engine')
 * The game's own passkeys still work from the local development addresses (localhost), which can't
 * use passkeys belonging to the engine's site.
 *
 * Devices: each browser or app install has its own signing key (device-key.js); the game signs every
 * activity with it, so a disputed claim or quest result can be checked against the device that
 * recorded it. Switching devices is fine; a device used by several accounts is recorded for each.
 *   device.register { publicKey, platform, proof, signedAt } → { deviceId }   on every sign-in; proof is
 *                                          the device's signature of register:<uid>:<deviceId>:<signedAt>
 *   device.list {}                       → { devices: [{ deviceId, name, platform, firstSeenAt, lastSeenAt, retiredAt }] }
 *   device.rename { deviceId, name } / device.retire { deviceId }   (a retired device's past activities keep their record)
 *
 * Reviewing a player (organisers with a live session; every call audited, with its reason):
 *   player.review { playerId, grantId, reason } → { file }   needs a passkey check for that player
 *                                          ('review'). The file: account (sign-up, last sign-in, sign-in
 *                                          methods, suspension), team, invitations, and each engine's part
 *                                          (onPlayerFile: quests and payments, land and activities, Strava,
 *                                          the player's audit trail, alerts). Personal data stays encrypted:
 *                                          pii_v1 reveals it, with its own passkey check
 *   player.suspend { playerId, grantId, reason, message } → { suspended }   a passkey check for that player
 *   player.unsuspend { playerId, grantId, reason } → { suspended: false }   ('account'). reason is the
 *   player.setVerified { playerId, grantId, reason, verified } → { verified }   an organiser verifies an account without its email ('account')
 *   organiser.list {} / organiser.set { playerId, roles, grantId, reason } / organiser.remove { playerId, grantId, reason } /
 *     organiser.openEnrolment { playerId, grantId, reason }   super admins manage organisers ('account' passkey check for that player)
 *   player.emailStatus {}                 → { unverified, verifiedByOrganiser }   player IDs, for the organisers' list
 *                                          organisers' own (audit log); message is what the player is told.
 *                                          A suspended player is signed out everywhere (sessions revoked), every
 *                                          open copy of the game stops at once (accountNotices/{uid}) and,
 *                                          signing in again, sees only the suspension: every other API refuses
 *                                          them (assertActive, used as each API's guard), the database rules
 *                                          refuse their writes, and their activities don't claim land.
 *                                          Organisers can't be suspended (remove their rights first)
 *   player.appealReply { playerId, response } → { status }   reply to a pending appeal without unlocking
 *                                          (unlocking is player.unsuspend); the player sees the reply
 *
 * A suspended player (these are the only operations open to them):
 *   account.status {}                    → { suspended, since?, message?, appeals?, appealsLeft?, verified?, signingUp? }
 *                                         signingUp: a new account that hasn't given its zip code (profile.setZip)
 *   account.appeal { text }              → { status: 'pending' }   up to MAX_APPEALS per suspension, one at a
 *                                          time; organisers get an alert
 *
 * Other engines use the service directly (same server): getPlayer, getPlayers, teamOf, membersOf,
 * isAdmin, requireOrganiser, organiserSession(context) → { expiresAt } | null, checkGrant, privateEnvelopes, organiserAreas(uid), addTotals, privacyZones(uid), onAccountDelete(async uid => …),
 * onPlayerFile(name, async uid => section), isSuspended(uid), assertActive(context),
 * verifyActivitySignature({ deviceId, userId, text, signature }) → 'verified' | 'unsigned' | 'invalid' | 'unknown_device' (running totals such as quest points or a team's
 * land score, inside their transaction).
 *
 * Storage: players/{userId} (public: nickname, presence, teamId, totals), identityPrivate/{userId}
 * (encrypted: email, real name, sign-in details), teams, invites, admins (set in the console),
 * passkeys, webauthnChallenges, stepUpGrants, organiserSessions, suspensions, devices. The last six and
 * identityPrivate are server-only; accountNotices is written by the server and read only by its player.
 */

import * as webauthnLibrary from '@simplewebauthn/server';
import { ApiError, defineApi, checkContent, cleanZip, parseZips } from '@questconquer/platform';
import { PUBLIC_FIELDS, privateField } from './profile-fields.js';
import { deviceIdOf, verifySignature } from './device-key.js';
import { captainOf, validateTeamName, maxTeamSize } from './teams.js';
import { validateNickname, isQuestionableName } from './names.js';
import { PRESENCE_TIMEOUT_MS, validateZones, questingVisibility, zoneEdge, sameZone } from './privacy.js';
import crypto from 'node:crypto';
import { ORGANISER_ROLES, rolesOf, hasRole } from './organiser-roles.js';

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const GRANT_TTL_MS = 5 * 60 * 1000;
const RECENT_SIGN_IN_MS = 10 * 60 * 1000;
const ORGANISER_SESSION_MS = 30 * 60 * 1000;
const STEP_UP_PURPOSES = ['pii', 'passkey', 'organiser', 'review', 'account'];
// Passkey checks for these are for one player only (the target)
const TARGETED_PURPOSES = ['review', 'account'];
const REASON_MIN = 8;
const DEVICE_PLATFORMS = ['browser', 'ios-app', 'android-app'];
const DEVICE_PROOF_MS = 10 * 60 * 1000;
const MAX_APPEALS = 3;
const APPEAL_MAX = 2000;
// What a suspended player can still do: see why, and appeal
const OPEN_WHEN_SUSPENDED = ['account.status', 'account.appeal'];
// What a new account can do before it has finished signing up (given its zip code)
// (and to see what the game holds on it: pii myData.download)
const OPEN_WHILE_SIGNING_UP = ['profile.checkIn', 'profile.setZip', 'profile.delete', 'account.status', 'myData.download'];
const AREA_NAME_MAX = 60;
const AREA_ZIPS_MAX = 5000;
const VERIFIED_PROVIDERS = ['google.com', 'apple.com'];
const ENROL_WINDOW_MS = 30 * 60 * 1000;   // How long an organiser has to add their first passkey

// A time from Firestore (a Timestamp, or milliseconds) as milliseconds
const millis = value => (value && typeof value.toMillis === 'function' ? value.toMillis() : Number(value) || 0);

/**
 * @param {Object} deps
 *   db (Firestore admin), FieldValue
 *   audit: { log(event, context) }
 *   vault: { seal(value, aad) } for the private profile
 *   alerts: { raise(alert) } for organisers (optional)
 *   webauthn: { origins: [allowed page origins], rpName } (+ library functions, replaceable in tests)
 *   authAdmin: { deleteUser(uid) } Firebase Auth (admin), for account deletion (optional)
 */
function createIdentityService({ db, FieldValue, audit, vault, webauthn = {}, alerts = null, authAdmin = null, changeIntents = { expect: async () => {} }, engineStepUp = null }) {
  const deleteHooks = [];
  const teamJoinHooks = [];   // async (userId, teamId) => …, e.g. the "first team" patch
  const fileSources = [];   // [name, async uid => section] for player.review
  const players = () => db.collection('players');
  const teams = () => db.collection('teams');
  const invites = () => db.collection('invites');
  const lib = { ...webauthnLibrary, ...webauthn };
  const origins = webauthn.origins || [];

  async function getPlayer(userId) {
    return (await players().doc(userId).get()).data() || {};
  }

  // { userId: player }
  async function getPlayers() {
    const snap = await players().get();
    const all = {};
    snap.forEach((doc) => { all[doc.id] = doc.data(); });
    return all;
  }

  async function teamOf(userId) {
    return (await getPlayer(userId)).teamId || null;
  }

  async function membersOf(teamId) {
    const snap = await players().where('teamId', '==', teamId).get();
    return snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  }

  /**
   * Add to running totals on players and teams, inside the caller's transaction
   * @param {Object} tx - Firestore transaction (or batch)
   * @param {Object} totals - { players: { id: { field: n } }, teams: { id: { field: n } } }
   */
  function addTotals(tx, { players: playerRows = {}, teams: teamRows = {} }) {
    const increments = row => Object.fromEntries(Object.entries(row).map(([field, n]) => [field, FieldValue.increment(n)]));
    for (const [id, row] of Object.entries(playerRows)) tx.set(players().doc(id), increments(row), { merge: true });
    for (const [id, row] of Object.entries(teamRows)) tx.set(teams().doc(id), increments(row), { merge: true });
  }

  // Cheeky but allowed names: organisers get an alert (once per name)
  async function flagName(kind, id, name) {
    if (!alerts || !isQuestionableName(name)) return;
    await alerts.raise({
      key: `name:${kind}:${id}:${name.toLowerCase()}`, type: 'questionable_name', severity: 'info',
      title: kind === 'team' ? 'Questionable team name' : 'Questionable nickname', detail: name, subject: { kind, id }
    });
  }

  // An organiser must have a verified email of their own; an organiser's say-so doesn't count for this
  async function isAdmin(userId) {
    if (!userId) return false;
    if (!(await db.collection('admins').doc(userId).get()).exists) return false;
    return Boolean(await emailVerifiedBy(userId));
  }

  // --- Location privacy: privacy zones and "questing now" (privacy.js) ---

  // A secure random number in [0, 1), for zones' hidden edges
  const secureRandom = () => crypto.randomInt(2 ** 32) / 2 ** 32;
  // Firestore can't hold nested arrays, so the edge is kept as JSON text
  const withEdge = zone => ({ ...zone, edge: zone.edge || JSON.stringify(zoneEdge(zone, secureRandom)) });
  const forPlayer = ({ edge, ...zone }) => zone;   // the hidden edge never leaves the server

  /**
   * A player's privacy zones, each with its hidden edge (server only: the player gets them through
   * privacy.zones, without it). Zones saved before hidden edges get theirs the first time they're read.
   */
  async function privacyZones(userId) {
    const ref = db.collection('privacyZones').doc(userId);
    const doc = await ref.get();
    const zones = doc.exists ? doc.data().zones || [] : [];
    if (zones.every(z => z.edge)) return zones;
    const edged = zones.map(withEdge);
    await ref.set({ zones: edged }, { merge: true });
    return edged;
  }

  // Who's out now: by name only for those who chose to be shown; everyone counts in stats/questing
  async function updatePresence(userId, { active, mode = null, startedAt = null }) {
    const player = await getPlayer(userId);
    const visibility = questingVisibility(player.questingVisibility);
    const now = Date.now();
    const keyRef = db.collection('presenceKeys').doc(userId);
    const keyDoc = await keyRef.get();
    const old = keyDoc.exists ? keyDoc.data() : null;
    // A new anonymous key for each activity, so the count can't be followed from one to the next
    const key = active ? (old && old.startedAt === startedAt ? old.key : crypto.randomBytes(12).toString('hex')) : null;

    const statsRef = db.collection('stats').doc('questing');
    await db.runTransaction(async (tx) => {
      const stats = await tx.get(statsRef);
      const next = {};
      for (const [k, at] of Object.entries((stats.exists && stats.data().active) || {})) {
        // Keys nobody has refreshed are dropped (the app closed without saying so)
        if (now - at <= PRESENCE_TIMEOUT_MS && (!old || k !== old.key)) next[k] = at;
      }
      if (key) next[key] = now;
      tx.set(statsRef, { active: next });
    });

    const presenceRef = db.collection('presence').doc(userId);
    if (!active) {
      await keyRef.delete();
      await presenceRef.delete();
      return;
    }
    if (!old || old.key !== key) await keyRef.set({ key, startedAt });
    if (visibility === 'nobody') await presenceRef.delete();
    else {
      await presenceRef.set({
        visibility, teamId: player.teamId || null, activeSince: startedAt || now, activeMode: mode === 'click' ? 'click' : 'gps', lastActiveAt: now
      });
    }
  }

  // Everything the game holds on a player, as organisers see it in a review and the player in Download my data
  async function playerFile(userId) {
    const playerDoc = await players().doc(userId).get();
    const player = playerDoc.exists ? { id: userId, ...playerDoc.data() } : null;
    const teamDoc = player && player.teamId ? await teams().doc(player.teamId).get() : null;
    const suspension = await db.collection('suspensions').doc(userId).get();
    const [invitesTo, invitesFrom] = await Promise.all([
      invites().where('toUserId', '==', userId).get(),
      invites().where('fromUserId', '==', userId).get()
    ]);
    const file = {
      playerId: userId,
      player,
      team: teamDoc && teamDoc.exists ? { id: teamDoc.id, name: teamDoc.data().name || null, captain: captainOf(teamDoc.data()) === userId } : null,
      account: await accountOf(userId),
      organiser: await isAdmin(userId),
      suspension: suspension.exists ? suspension.data() : null,
      invites: [...invitesTo.docs, ...invitesFrom.docs].map(doc => ({ id: doc.id, ...doc.data() }))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    };
    file.devices = await devicesOf(userId);
    const verifiedDoc = await db.collection('verifiedAccounts').doc(userId).get();
    file.verification = { by: await verifiedBy(userId), override: verifiedDoc.exists ? verifiedDoc.data() : null };
    // The profile: public parts as players see them; private details only as which ones exist
    const [privateDoc, shareDoc] = await Promise.all([
      db.collection('privateProfiles').doc(userId).get(),
      db.collection('teamShares').doc(userId).get()
    ]);
    file.profile = {
      description: (player && player.description) || null,
      pronouns: (player && player.pronouns) || null,
      sharedWithPlayers: (player && player.shared) || {},
      privateDetails: privateDoc.exists
        ? { present: privateDoc.data().present || [], shares: privateDoc.data().shares || {}, updatedAt: privateDoc.data().updatedAt || null }
        : null,
      teammatesSharedWith: shareDoc.exists ? (shareDoc.data().recipientIds || []).length : 0
    };
    // Each engine's part of the record
    for (const [name, load] of fileSources) file[name] = await load(userId);
    return file;
  }

  // The sealed private details: pii (sign-in details), zip ({ zipCode }, sealed for identityPrivate/<uid>/zip)
  async function privateEnvelopes(userId) {
    const doc = await db.collection('identityPrivate').doc(userId).get();
    return doc.exists ? { pii: doc.data().pii || null, zip: doc.data().zip || null } : { pii: null, zip: null };
  }

  // --- Areas (sets of zip codes): who can sign up, and where an organiser can set up quests ---

  /**
   * Each player's account notice (accountNotices/{uid}): only the player reads it, and every open copy
   * of the game watches it, so a suspension reaches all their devices at once (as soon as each is
   * online) instead of when their sign-in runs out. It holds only that they're suspended and when:
   * the message and appeals come from account.status
   */
  const notice = userId => db.collection('accountNotices').doc(userId);

  const areas = () => db.collection('areas');
  const signupHold = userId => db.collection('signupHolds').doc(userId);

  // The zip codes that can sign up (settings/game.signupLimit.areaIds), or null when anyone can
  async function signupZips() {
    const settings = (await db.collection('settings').doc('game').get()).data() || {};
    const ids = ((settings.signupLimit || {}).areaIds || []).filter(id => typeof id === 'string' && id);
    if (!ids.length) return null;
    const docs = await Promise.all(ids.map(id => areas().doc(id).get()));
    return new Set(docs.filter(d => d.exists).flatMap(d => d.data().zips || []));
  }

  /**
   * The areas an organiser is limited to (admins/{uid}.areaIds), or null when they can work anywhere.
   * Only quest admins' work is limited for now: their quests must be inside these zip codes.
   * @returns {Promise<Object|null>} { areaIds, names, zips: Set }
   */
  async function organiserAreas(userId) {
    const admin = (await db.collection('admins').doc(userId).get()).data();
    const ids = admin && Array.isArray(admin.areaIds) ? admin.areaIds : [];
    if (!ids.length) return null;
    const docs = (await Promise.all(ids.map(id => areas().doc(id).get()))).filter(d => d.exists);
    return { areaIds: ids, names: docs.map(d => d.data().name), zips: new Set(docs.flatMap(d => d.data().zips || [])) };
  }

  /**
   * A new account that hasn't finished signing up: held for its zip code, or with no public record
   * yet (only joining makes one: profile.checkIn for an account that isn't held, profile.setZip for
   * one that is). So skipping checkIn, or calling anything else first, doesn't get round the hold
   */
  async function isSigningUp(userId) {
    const [hold, playerDoc] = await Promise.all([signupHold(userId).get(), players().doc(userId).get()]);
    return hold.exists || !playerDoc.exists;
  }

  // Holds are made and lifted in transactions, so a check-in on one device and the zip code on
  // another can't leave a player who has joined held again. (Holds decide who can play: the change
  // watcher alerts on any write the server didn't announce first)
  async function holdIfNew(userId, now) {
    const holdRef = signupHold(userId);
    const playerRef = players().doc(userId);
    const [hold, playerDoc] = await Promise.all([holdRef.get(), playerRef.get()]);
    if (hold.exists === !playerDoc.exists) return hold.exists;   // held and new, or playing and not held
    await changeIntents.expect('signupHolds', userId);
    return db.runTransaction(async (tx) => {
      const [h, p] = [await tx.get(holdRef), await tx.get(playerRef)];
      if (p.exists) {
        if (h.exists) tx.delete(holdRef);   // joined already (left over from before these transactions)
        return false;
      }
      if (!h.exists) tx.set(holdRef, { createdAt: now });
      return true;
    });
  }

  // A held (or brand new) account joins: its public record is made and any hold lifted together
  async function joinFromHold(userId, now) {
    const holdRef = signupHold(userId);
    const playerRef = players().doc(userId);
    if ((await holdRef.get()).exists) await changeIntents.expect('signupHolds', userId);
    return db.runTransaction(async (tx) => {
      const [h, p] = [await tx.get(holdRef), await tx.get(playerRef)];
      if (p.exists && !h.exists) return false;   // already playing
      tx.set(playerRef, { updatedAt: now, joinedAt: now }, { merge: true });
      if (h.exists) tx.delete(holdRef);
      return true;
    });
  }

  async function checkAreaIds(areaIds) {
    const ids = [...new Set((Array.isArray(areaIds) ? areaIds : []).map(String))];
    for (const id of ids) {
      if (!(await areas().doc(id).get()).exists) throw new ApiError('invalid-argument', 'One of those areas no longer exists');
    }
    return ids;
  }

  // --- Passkeys and step-up ---

  // The page's origin must be one of ours; the passkey is bound to its host name
  function relyingParty(context) {
    const origin = context.origin;
    if (!origin || !origins.includes(origin)) throw new ApiError('failed-precondition', 'Passkeys only work on the game\'s own site');
    return { origin, rpID: new URL(origin).hostname };
  }

  async function requireAdminUser(context) {
    if (!(await isAdmin(context.uid))) throw new ApiError('permission-denied', 'Organisers only');
  }

  // A live organiser session: a passkey check in the last 30 minutes, from this same sign-in
  async function organiserSession(context) {
    if (!context.uid) return null;
    const doc = await db.collection('organiserSessions').doc(context.uid).get();
    if (!doc.exists) return null;
    const session = doc.data();
    const authTime = context.token && context.token.authTime;
    if (session.expiresAt <= Date.now() || !authTime || session.authTime !== authTime) return null;
    return session;
  }

  /**
   * For every organiser tool: an organiser holding one of these levels (organiser-roles.js; a super admin
   * holds them all, and only a super admin passes if none are named), with a live organiser session
   * @throws permission-denied (details.reason 'organiser-session-required' when only the passkey check is missing)
   */
  async function requireOrganiser(context, ...wanted) {
    await requireAdminUser(context);
    if (!(await organiserSession(context))) {
      throw new ApiError('permission-denied', 'Confirm it\'s you with your passkey first', { reason: 'organiser-session-required' });
    }
    const roles = rolesOf((await db.collection('admins').doc(context.uid).get()).data());
    if (!hasRole(roles, ...wanted)) {
      throw new ApiError('permission-denied', 'Your organiser levels don\'t include this', { reason: 'organiser-level' });
    }
  }

  async function passkeysOf(userId) {
    const snap = await db.collection('passkeys').where('uid', '==', userId).get();
    return snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  }

  // Organiser passkeys through Identity Engine: on the game's site wherever the project runs it.
  // The local development addresses keep the game's own passkeys (the engine's belong to its site)
  const LOCAL_HOSTS = ['localhost', '127.0.0.1'];
  const hostOf = (origin) => { try { return new URL(origin).hostname; } catch { return ''; } };
  const viaEngine = context => Boolean(engineStepUp) && !LOCAL_HOSTS.includes(hostOf(context.origin));
  const refuseHere = () => {
    throw new ApiError('failed-precondition', 'Organiser passkeys are set up and checked with Identity Engine on this site', { reason: 'identity-engine' });
  };

  // The organiser's engine passkeys that an enrolment approved, still registered at the engine
  async function approvedEnginePasskeys(userId, adminData = null) {
    const data = adminData || ((await db.collection('admins').doc(userId).get()).data() || {});
    const approved = Array.isArray(data.enginePasskeys) ? data.enginePasskeys : [];
    if (!approved.length) return [];
    return (await engineStepUp.passkeys(userId)).filter(k => approved.includes(k.id));
  }

  async function saveChallenge(userId, purpose, challenge, rpID, target = null) {
    const ref = db.collection('webauthnChallenges').doc();
    await ref.set({ uid: userId, purpose, target, challenge, rpID, expiresAt: Date.now() + CHALLENGE_TTL_MS, used: false });
    return ref.id;
  }

  // Each challenge works once, for its own user and purpose, within 5 minutes
  async function takeChallenge(challengeId, userId, purpose) {
    const ref = db.collection('webauthnChallenges').doc(String(challengeId || ''));
    return db.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      const data = doc.exists ? doc.data() : null;
      if (!data || data.uid !== userId || data.purpose !== purpose || data.used || data.expiresAt < Date.now()) {
        throw new ApiError('failed-precondition', 'That passkey request has expired: try again');
      }
      tx.update(ref, { used: true, usedAt: Date.now() });
      return data;
    });
  }

  /**
   * Is this a live step-up grant for this user and purpose (and, for one-player purposes, this player)?
   */
  async function checkGrant(grantId, userId, purpose, target = undefined) {
    if (typeof grantId !== 'string' || !grantId) return false;
    const doc = await db.collection('stepUpGrants').doc(grantId).get();
    if (!doc.exists) return false;
    const grant = doc.data();
    if (target !== undefined && grant.target !== target) return false;
    return grant.uid === userId && grant.purpose === purpose && grant.expiresAt > Date.now();
  }

  // A passkey check passed (the game's own, or the engine's): a grant for 5 minutes, or for
  // 'organiser' a session for 30 minutes tied to this sign-in
  async function issueGrant(context, purpose, target, passkeyId, extra = {}) {
    const grant = db.collection('stepUpGrants').doc();
    const expiresAt = Date.now() + (purpose === 'organiser' ? ORGANISER_SESSION_MS : GRANT_TTL_MS);
    await grant.set({ uid: context.uid, purpose, target: target || null, passkeyId, createdAt: Date.now(), expiresAt, ...extra });
    if (purpose === 'organiser') {
      // Tied to this sign-in: the database rules check the same sign-in time on quest and settings edits
      await db.collection('organiserSessions').doc(context.uid).set({
        expiresAt, authTime: (context.token && context.token.authTime) || null, passkeyId, grantId: grant.id, startedAt: Date.now()
      });
    }
    await audit.log({ type: 'step_up', userId: context.uid, purpose, targetUserId: target || null, passkeyId, grantId: grant.id, ...extra }, context);
    return { grantId: grant.id, expiresAt };
  }

  // --- Devices ---

  const devices = () => db.collection('devices');

  /**
   * Does this signature come from a device registered to this player, over exactly this text?
   * @returns {Promise<string>} 'verified' | 'unsigned' | 'invalid' | 'unknown_device'
   */
  async function verifyActivitySignature({ deviceId, userId, text, signature }) {
    if (!deviceId || !signature) return 'unsigned';
    const doc = await devices().doc(String(deviceId)).get();
    if (!doc.exists || !(doc.data().userIds || []).includes(userId)) return 'unknown_device';
    return (await verifySignature(doc.data().publicKey, text, signature)) ? 'verified' : 'invalid';
  }

  // A player's devices, as organisers see them: with every other account that has used each
  async function devicesOf(userId) {
    const snap = await devices().where('userIds', 'array-contains', userId).get();
    return snap.docs.map((doc) => {
      const d = doc.data();
      const mine = (d.users || {})[userId] || {};
      return {
        deviceId: doc.id, platform: d.platform || null, name: mine.name || null,
        firstSeenAt: mine.firstSeenAt || null, lastSeenAt: mine.lastSeenAt || null, retiredAt: mine.retiredAt || null,
        otherAccounts: (d.userIds || []).filter(id => id !== userId)
      };
    }).sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
  }

  async function ownDevice(userId, deviceId) {
    const ref = devices().doc(String(deviceId || ''));
    const doc = await ref.get();
    if (!doc.exists || !(doc.data().userIds || []).includes(userId)) throw new ApiError('not-found', 'That isn\'t one of your devices');
    return { ref, data: doc.data() };
  }

  // --- Suspensions ---

  async function isSuspended(userId) {
    if (!userId) return false;
    return (await db.collection('suspensions').doc(userId).get()).exists;
  }

  // Every API's guard (functions/src/server.js): a suspended player can't do anything
  async function assertActive(context = {}, op = null) {
    if (!context.uid) return;
    const [suspended, signingUp] = await Promise.all([
      OPEN_WHEN_SUSPENDED.includes(op) ? false : isSuspended(context.uid),
      OPEN_WHILE_SIGNING_UP.includes(op) ? false : isSigningUp(context.uid)
    ]);
    if (suspended) throw new ApiError('permission-denied', 'This account is suspended. Contact the organisers.', { reason: 'suspended' });
    if (signingUp) throw new ApiError('permission-denied', 'Finish signing up first: enter your zip code', { reason: 'signup-needed' });
  }

  // --- Verified accounts ---

  /**
   * How an account is verified, or null. Google and Apple sign-ins count; email accounts verify by the
   * emailed link; organisers can verify a testing account (verifiedAccounts/{uid}, server-only).
   * Asks Firebase Auth rather than the caller's token, which is out of date until it's refreshed.
   */
  async function verifiedBy(userId) {
    const own = await emailVerifiedBy(userId);
    if (own) return own;
    return (await db.collection('verifiedAccounts').doc(userId).get()).exists ? 'organiser' : null;
  }

  // The account's own email: 'provider' (Google, Apple), 'email' (the emailed link), or null
  async function emailVerifiedBy(userId) {
    if (!authAdmin || !authAdmin.getUser) return 'unchecked';
    try {
      return emailStatus(await authAdmin.getUser(userId));
    } catch (error) {
      if (error.code === 'auth/user-not-found') return null;
      throw error;
    }
  }

  function emailStatus(user) {
    if ((user.providerData || []).some(p => VERIFIED_PROVIDERS.includes(p.providerId))) return 'provider';
    return user.emailVerified ? 'email' : null;
  }

  // Organisers are added in the Firebase console, so this can't be stopped there: an unverified email
  // is taken straight back out (admins/{uid} written: functions/src/index.js)
  async function refuseUnverifiedOrganiser(userId) {
    const ref = db.collection('admins').doc(userId);
    if (!(await ref.get()).exists || await emailVerifiedBy(userId)) return false;
    await changeIntents.expect('admins', userId);
    await ref.delete();
    await audit.log({ type: 'admin_refused', userId, targetUserId: userId, reason: 'The account\'s email isn\'t verified', severity: 'high' });
    return true;
  }

  async function isVerified(userId) {
    return Boolean(await verifiedBy(userId));
  }

  async function assertVerified(userId) {
    if (!(await isVerified(userId))) {
      throw new ApiError('failed-precondition', 'Verify your email first: use the link we sent you', { reason: 'needs-verification' });
    }
  }

  function assertNotSelf(userId, context) {
    if (userId === context.uid) throw new ApiError('invalid-argument', 'Another super admin has to change your own organiser record');
  }

  // There's always a super admin who can still get in
  async function assertAnotherSuperAdmin(userId) {
    const others = (await db.collection('admins').get()).docs.filter(doc => doc.id !== userId && rolesOf(doc.data()).includes('superadmin'));
    for (const doc of others) {
      if ((await passkeysOf(doc.id)).length && await isAdmin(doc.id)) return;
    }
    throw new ApiError('failed-precondition', 'There has to be another super admin with a passkey first', { reason: 'last-superadmin' });
  }

  // The reason given for a review or an account change, and the player-specific passkey check
  async function requirePlayerAction(context, purpose, { playerId, grantId, reason }, role = 'useradmin') {
    await requireOrganiser(context, role);
    if (typeof playerId !== 'string' || !playerId) throw new ApiError('invalid-argument', 'Which player?');
    const why = String(reason || '').trim();
    if (why.length < REASON_MIN) throw new ApiError('invalid-argument', 'Say why (at least a few words)');
    if (!(await checkGrant(grantId, context.uid, purpose, playerId))) {
      throw new ApiError('permission-denied', 'Confirm with your passkey first', { reason: 'step-up-required' });
    }
    return why.slice(0, 500);
  }

  // Sign-up and sign-in times and sign-in methods; never the email (that's personal data, revealed by pii_v1)
  async function accountOf(userId) {
    if (!authAdmin || !authAdmin.getUser) return null;
    try {
      const user = await authAdmin.getUser(userId);
      return {
        createdAt: user.metadata && user.metadata.creationTime ? Date.parse(user.metadata.creationTime) : null,
        lastSignInAt: user.metadata && user.metadata.lastSignInTime ? Date.parse(user.metadata.lastSignInTime) : null,
        providers: (user.providerData || []).map(p => p.providerId),
        emailVerified: Boolean(user.emailVerified),
        disabled: Boolean(user.disabled)
      };
    } catch (error) {
      if (error.code === 'auth/user-not-found') return { deleted: true };
      throw error;
    }
  }

  // --- Teams ---

  async function logTeamEvent(type, userId, details, context = null) {
    const player = await getPlayer(userId);
    await audit.log({ type, userId, userName: player.name || null, teamId: player.teamId || null, ...details }, context);
  }

  // A full team takes no one else (settings/game.maxTeamSize); teams already over it keep their members
  async function assertRoom(team) {
    const settings = await db.collection('settings').doc('game').get();
    const limit = maxTeamSize(settings.exists ? settings.data() : null);
    if ((await membersOf(team.id)).length >= limit) {
      throw new ApiError('resource-exhausted', `${team.name} is full (${limit} players)`);
    }
  }

  async function loadTeam(teamId) {
    if (typeof teamId !== 'string' || !teamId) throw new ApiError('invalid-argument', 'Which team?');
    const doc = await teams().doc(teamId).get();
    if (!doc.exists || doc.data().dissolved) throw new ApiError('not-found', 'That team no longer exists');
    return { id: doc.id, ...doc.data() };
  }

  function requireCaptain(team, userId) {
    if (captainOf(team) !== userId) throw new ApiError('permission-denied', 'Only the team captain can do that');
  }

  // Leave the current team first (captains of a team with other members must hand over first)
  async function leaveCurrentTeam(userId, player) {
    if (!player.teamId) return;
    const current = await teams().doc(player.teamId).get();
    if (current.exists && !current.data().dissolved && captainOf(current.data()) === userId) {
      const others = (await membersOf(player.teamId)).filter(m => m.id !== userId);
      if (others.length) {
        throw new ApiError('failed-precondition', `You're captain of ${current.data().name}: make another member captain (or dissolve the team) first`);
      }
      await dissolve(player.teamId, userId, 'captain left');
      return;
    }
    await players().doc(userId).set({ teamId: null, teamJoinedAt: null }, { merge: true });
    await teamShareLeft(userId);
  }

  // --- Teammate shares: encrypted on the players' devices; the server can only remove them ---

  // A player left their team: what they shared was for that team, and what others shared with them is no longer theirs
  async function teamShareLeft(userId) {
    await db.collection('teamShares').doc(userId).delete();
    const snap = await db.collection('teamShares').where('recipientIds', 'array-contains', userId).get();
    for (const doc of snap.docs) {
      const { recipientIds = [], recipients = {} } = doc.data();
      const rest = { ...recipients };
      delete rest[userId];
      await doc.ref.update({ recipientIds: recipientIds.filter(id => id !== userId), recipients: rest });
    }
  }

  async function joinTeam(userId, team) {
    await players().doc(userId).set({ teamId: team.id, teamJoinedAt: Date.now() }, { merge: true });
    for (const hook of teamJoinHooks) await hook(userId, team.id).catch(() => {});
    // A team set up by an organiser without a captain: the first to join leads it
    if (team.name && !captainOf(team)) await teams().doc(team.id).update({ captainId: userId, founder: userId });
    // Any other pending invitations to this team are no longer needed
    const pending = await invites().where('toUserId', '==', userId).where('status', '==', 'pending').get();
    for (const doc of pending.docs) {
      if (doc.data().teamId === team.id) await doc.ref.update({ status: 'accepted', respondedAt: Date.now() });
    }
  }

  async function dissolve(teamId, userId, reason) {
    const members = await membersOf(teamId);
    const batch = db.batch();
    for (const m of members) batch.set(players().doc(m.id), { teamId: null, teamJoinedAt: null }, { merge: true });
    batch.set(teams().doc(teamId), { dissolved: true, dissolvedAt: Date.now(), dissolvedBy: userId }, { merge: true });
    const pending = await invites().where('teamId', '==', teamId).where('status', '==', 'pending').get();
    for (const doc of pending.docs) batch.update(doc.ref, { status: 'cancelled', respondedAt: Date.now() });
    await batch.commit();
    for (const m of members) await teamShareLeft(m.id);
    await logTeamEvent('team_dissolve', userId, { dissolvedTeamId: teamId, members: members.length, reason });
  }

  // Each team operation gets the caller's ID and current player record; its audit events get the caller's details
  const withPlayer = handler => async (payload, context) => {
    const log = (type, userId, details) => logTeamEvent(type, userId, details, context);
    return handler(payload, context.uid, await getPlayer(context.uid), log);
  };

  const api = defineApi({
    name: 'identity',
    version: 1,
    operations: {
      'profile.checkIn': async (payload, context) => {
        const userId = context.uid;
        const token = context.token || {};
        const now = Date.now();
        const ref = db.collection('identityPrivate').doc(userId);
        const before = await ref.get();
        // A new account (no public record yet) gives its zip code before it can play (profile.setZip);
        // until then it's held (signupHolds, which the database rules check too)
        const signingUp = await holdIfNew(userId, now);
        const zipNeeded = !(before.exists && before.data().zip);
        const pii = {
          email: token.email || null,
          emailVerified: Boolean(token.emailVerified),
          realName: token.name || null,
          provider: context.signInProvider || null,
          lastSignInAt: now,
          lastSignInIp: context.ip || null
        };
        await ref.set({ pii: await vault.seal(pii, `identityPrivate/${userId}`), updatedAt: now }, { merge: true });
        if (signingUp) {
          await audit.log({ type: 'sign_in', userId, provider: context.signInProvider || null, email: token.email || null, signingUp: true }, context);
          return { signingUp: true, zipNeeded: true, nicknameNeeded: true, previousVisitAt: null };
        }
        // Every signed-in player has a public record (counted as a questor, can be invited)
        await players().doc(userId).set({ updatedAt: now }, { merge: true });
        // Real names are private, and nicknames must follow the name rules: otherwise it's cleared
        const player = await getPlayer(userId);
        let nicknameNeeded = !player.name;
        const isRealName = player.name && token.name && player.name.trim().toLowerCase() === token.name.trim().toLowerCase();
        const breaksRules = player.name && !validateNickname(player.name).valid;
        if (isRealName || breaksRules) {
          await changeIntents.expect('players', userId);
          await players().doc(userId).set({ name: null }, { merge: true });
          await audit.log({ type: 'nickname_cleared', userId, from: breaksRules ? player.name : null,
            reason: breaksRules ? 'breaks the name rules' : 'was the account\'s real name' }, context);
          nicknameNeeded = true;
        }
        // Sign-in times are private now; drop the old public one
        if (player.lastSeenAt !== undefined) await players().doc(userId).set({ lastSeenAt: FieldValue.delete() }, { merge: true });
        // The last visit, kept where only the server reads it
        const visitRef = db.collection('visits').doc(userId);
        const visit = await visitRef.get();
        const previousVisitAt = visit.exists ? visit.data().lastVisitAt || null : null;
        await visitRef.set({ lastVisitAt: now });
        await audit.log({ type: 'sign_in', userId, userName: nicknameNeeded ? null : player.name || null, teamId: player.teamId || null,
          provider: context.signInProvider || null, email: token.email || null }, context);
        return { nicknameNeeded, previousVisitAt, zipNeeded, signingUp: false };
      },

      // A new account finishes signing up with its zip code (refused if sign-ups are limited to areas
      // that don't include it); anyone else is changing theirs, and keeps playing whatever it is
      'profile.setZip': async ({ zip }, context) => {
        const userId = context.uid;
        const zipCode = cleanZip(zip);
        if (!zipCode) throw new ApiError('invalid-argument', 'Enter a 5-digit US zip code');
        // Held, or new and hasn't checked in yet: either way it's signing up, and the limit applies
        const signingUp = await isSigningUp(userId);
        if (signingUp) {
          const open = await signupZips();
          if (open && !open.has(zipCode)) {
            await audit.log({ type: 'signup_refused', userId, zipCode }, context);
            throw new ApiError('failed-precondition', 'Patch Quest isn\'t open in your area yet', { reason: 'area-not-open' });
          }
        }
        const now = Date.now();
        await db.collection('identityPrivate').doc(userId).set({
          zip: await vault.seal({ zipCode }, `identityPrivate/${userId}/zip`), zipSetAt: now
        }, { merge: true });
        if (!signingUp || !(await joinFromHold(userId, now))) {
          await audit.log({ type: 'zip_change', userId, zipCode }, context);
          return { joined: false };
        }
        await audit.log({ type: 'signup', userId, zipCode }, context);
        return { joined: true };
      },

      // --- Areas (settings admins): named sets of zip codes ---

      'area.save': async ({ areaId, name, zips }, context) => {
        await requireOrganiser(context, 'settingsadmin');
        const label = String(name || '').trim().replace(/\s+/g, ' ');
        if (!label || label.length > AREA_NAME_MAX) throw new ApiError('invalid-argument', `Name the area (up to ${AREA_NAME_MAX} characters)`);
        if (!checkContent(label).ok) throw new ApiError('invalid-argument', 'That name isn\'t allowed');
        const parsed = parseZips(Array.isArray(zips) ? zips.join(' ') : zips);
        if (parsed.bad.length) throw new ApiError('invalid-argument', `These aren't zip codes: ${parsed.bad.slice(0, 5).join(', ')}`);
        if (!parsed.zips.length) throw new ApiError('invalid-argument', 'Choose at least one zip code');
        if (parsed.zips.length > AREA_ZIPS_MAX) throw new ApiError('invalid-argument', `An area can have up to ${AREA_ZIPS_MAX} zip codes`);
        const ref = areaId ? areas().doc(String(areaId)) : areas().doc();
        const existing = areaId ? await ref.get() : null;
        if (areaId && !existing.exists) throw new ApiError('not-found', 'That area no longer exists');
        const was = new Set(existing ? existing.data().zips || [] : []);
        const now = Date.now();
        await changeIntents.expect('areas', ref.id);
        await ref.set({
          name: label, zips: parsed.zips, updatedAt: now, updatedBy: context.uid,
          ...(existing ? {} : { createdAt: now, createdBy: context.uid })
        }, { merge: true });
        await audit.log({ type: existing ? 'area_changed' : 'area_created', userId: context.uid, areaId: ref.id, name: label,
          zips: parsed.zips.length, added: parsed.zips.filter(z => !was.has(z)).length,
          removed: [...was].filter(z => !parsed.zips.includes(z)).length }, context);
        return { areaId: ref.id, zips: parsed.zips.length };
      },

      'area.remove': async ({ areaId }, context) => {
        await requireOrganiser(context, 'settingsadmin');
        const ref = areas().doc(String(areaId || ''));
        const doc = await ref.get();
        if (!doc.exists) return { removed: false };
        const settings = (await db.collection('settings').doc('game').get()).data() || {};
        if (((settings.signupLimit || {}).areaIds || []).includes(doc.id)) {
          throw new ApiError('failed-precondition', 'Sign-ups use this area: take it off "Who can sign up" first', { reason: 'area-in-use' });
        }
        const organisers = await db.collection('admins').where('areaIds', 'array-contains', doc.id).get();
        if (!organisers.empty) {
          throw new ApiError('failed-precondition', `${organisers.size} organiser${organisers.size === 1 ? ' is' : 's are'} limited to this area: change them on the Organisers tab first`, { reason: 'area-in-use' });
        }
        const { name } = doc.data();
        await changeIntents.expect('areas', doc.id);
        await ref.delete();
        await audit.log({ type: 'area_removed', userId: context.uid, areaId: doc.id, name: name || null }, context);
        return { removed: true };
      },

      'profile.setNickname': async ({ name }, context) => {
        const value = String(name || '').trim().replace(/\s+/g, ' ');
        const check = validateNickname(value);
        if (!check.valid) {
          await audit.log({ type: 'nickname_refused', userId: context.uid, attempted: value.slice(0, 60) }, context);
          throw new ApiError('invalid-argument', check.error);
        }
        const player = await getPlayer(context.uid);
        if (player.name === value) return { name: value };
        await changeIntents.expect('players', context.uid);
        await players().doc(context.uid).set({ name: value, nameChangedAt: Date.now() }, { merge: true });
        await audit.log({ type: 'nickname_change', userId: context.uid, userName: value, from: player.name || null, to: value }, context);
        await flagName('player', context.uid, value);
        return { name: value };
      },

      'privacy.zones': async (payload, context) => ({ zones: (await privacyZones(context.uid)).map(forPlayer) }),

      'privacy.setZones': async ({ zones }, context) => {
        const check = validateZones(zones);
        if (!check.ok) throw new ApiError('invalid-argument', check.error);
        // A zone kept from before keeps its hidden edge; a new or changed one gets its own
        const before = await privacyZones(context.uid);
        const saved = check.zones.map(zone => withEdge({ ...zone, edge: (before.find(b => sameZone(b, zone)) || {}).edge || null }));
        await db.collection('privacyZones').doc(context.uid).set({ zones: saved, updatedAt: Date.now() });
        await audit.log({ type: 'privacy_zones_change', userId: context.uid, zones: check.zones.length }, context);
        return { zones: saved.map(forPlayer) };
      },

      'presence.update': async ({ active, mode, startedAt }, context) => {
        await updatePresence(context.uid, { active: Boolean(active), mode, startedAt: Number(startedAt) || null });
        return {};
      },

      'presence.setVisibility': async ({ visibility }, context) => {
        if (questingVisibility(visibility) !== visibility) throw new ApiError('invalid-argument', 'Choose nobody, team or everyone');
        await players().doc(context.uid).set({ questingVisibility: visibility }, { merge: true });
        const presence = await db.collection('presence').doc(context.uid).get();
        if (presence.exists) {
          if (visibility === 'nobody') await presence.ref.delete();
          else await presence.ref.update({ visibility });
        }
        return { visibility };
      },

      'profile.delete': async ({ confirm }, context) => {
        const userId = context.uid;
        if (confirm !== 'DELETE') throw new ApiError('invalid-argument', 'Type DELETE to confirm');
        if (await isAdmin(userId)) {
          throw new ApiError('failed-precondition', 'Organisers can\'t delete their account here: ask a super admin to remove your organiser rights first', { reason: 'organiser' });
        }
        if (!context.token || !context.token.authTime || Date.now() - context.token.authTime > RECENT_SIGN_IN_MS) {
          throw new ApiError('failed-precondition', 'For your safety, sign out and in again, then delete your account within 10 minutes', { reason: 'recent-sign-in-required' });
        }
        const player = await getPlayer(userId);
        await leaveCurrentTeam(userId, player);   // a captain with teammates must hand over first
        // Each engine removes its part (routes, land, quest results, Strava link)
        for (const hook of deleteHooks) await hook(userId);
        // Invitations to and from them, whatever their state
        for (const field of ['toUserId', 'fromUserId']) {
          for (const doc of (await invites().where(field, '==', userId).get()).docs) await doc.ref.delete();
        }
        // Teams they founded, led or dissolved keep going (or stay dissolved) without their ID
        for (const field of ['captainId', 'founder', 'dissolvedBy', 'createdBy']) {
          for (const doc of (await teams().where(field, '==', userId).get()).docs) await doc.ref.update({ [field]: null });
        }
        // Alerts about them (e.g. a questionable nickname) and their sign-in challenges
        for (const doc of (await db.collection('alerts').where('subject.id', '==', userId).get()).docs) await doc.ref.delete();
        for (const doc of (await db.collection('webauthnChallenges').where('uid', '==', userId).get()).docs) await doc.ref.delete();
        await db.collection('presenceKeys').doc(userId).delete();
        for (const doc of (await db.collection('passkeys').where('uid', '==', userId).get()).docs) {
          await changeIntents.expect('passkeys', doc.id);
          await doc.ref.delete();
        }
        await db.collection('organiserSessions').doc(userId).delete();
        await changeIntents.expect('verifiedAccounts', userId);
        await db.collection('verifiedAccounts').doc(userId).delete();
        await db.collection('identityPrivate').doc(userId).delete();
        if ((await signupHold(userId).get()).exists) {
          await changeIntents.expect('signupHolds', userId);
          await signupHold(userId).delete();
        }
        await db.collection('privacyZones').doc(userId).delete();
        await db.collection('visits').doc(userId).delete();
        await notice(userId).delete();
        await updatePresence(userId, { active: false });
        // Their private details (encrypted on their device) and what they shared with teammates
        await db.collection('privateProfiles').doc(userId).delete();
        await db.collection('playerKeys').doc(userId).delete();
        await teamShareLeft(userId);
        // Their devices: forgotten for them (a device another account also uses keeps that account's record)
        for (const doc of (await devices().where('userIds', 'array-contains', userId).get()).docs) {
          const { userIds = [], users = {} } = doc.data();
          const rest = { ...users };
          delete rest[userId];
          const others = userIds.filter(id => id !== userId);
          if (others.length) await doc.ref.update({ userIds: others, users: rest });
          else await doc.ref.delete();
        }
        await changeIntents.expect('players', userId);
        await players().doc(userId).delete();
        // Their audit events keep only a summary; only their key file can unlock the rest
        await audit.forgetPlayer(userId);
        await audit.log({ type: 'account_deleted', userId, teamId: player.teamId || null }, context);
        if (authAdmin) await authAdmin.deleteUser(userId);
        return { deleted: true };
      },

      'player.review': async (payload, context) => {
        const why = await requirePlayerAction(context, 'review', payload);
        const userId = payload.playerId;
        const file = await playerFile(userId);
        await audit.log({ type: 'player_review', userId: context.uid, targetUserId: userId, reason: why, grantId: payload.grantId }, context);
        return { file };
      },

      'player.suspend': async (payload, context) => {
        const why = await requirePlayerAction(context, 'account', payload);
        const userId = payload.playerId;
        if (userId === context.uid) throw new ApiError('invalid-argument', 'You can\'t suspend your own account');
        if (await isAdmin(userId)) throw new ApiError('failed-precondition', 'Organisers can\'t be suspended: a super admin has to remove their organiser rights first (Organisers tab)', { reason: 'organiser' });
        const message = String(payload.message || '').trim();
        if (message.length < REASON_MIN) throw new ApiError('invalid-argument', 'Write the message the player will see (at least a few words)');
        const ref = db.collection('suspensions').doc(userId);
        if ((await ref.get()).exists) return { suspended: true };
        const player = await getPlayer(userId);
        await changeIntents.expect('suspensions', userId);
        const since = Date.now();
        await ref.set({ since, by: context.uid, reason: why, message: message.slice(0, 500), appeals: [] });
        // Every open copy of the game stops at once (the database rules and APIs already refuse them)
        await notice(userId).set({ suspended: true, since, changedAt: since });
        // Signed out everywhere; signing in again, they see the suspension and can appeal
        if (authAdmin && authAdmin.revokeRefreshTokens) await authAdmin.revokeRefreshTokens(userId);
        await audit.log({ type: 'player_suspended', userId: context.uid, targetUserId: userId, reason: why,
          message: message.slice(0, 500), severity: 'high' }, context);
        return { suspended: true };
      },

      'player.unsuspend': async (payload, context) => {
        const why = await requirePlayerAction(context, 'account', payload);
        const userId = payload.playerId;
        const ref = db.collection('suspensions').doc(userId);
        const existing = await ref.get();
        if (!existing.exists) return { suspended: false };
        const suspendedSince = existing.data().since || null;
        const pendingAppeal = (existing.data().appeals || []).some(a => a.status === 'pending');
        const player = await getPlayer(userId);
        await changeIntents.expect('suspensions', userId);
        await ref.delete();
        await notice(userId).delete();   // an open suspended screen goes back into the game
        if (authAdmin && authAdmin.updateUser) await authAdmin.updateUser(userId, { disabled: false });
        await audit.log({ type: 'player_unsuspended', userId: context.uid, targetUserId: userId, reason: why,
          suspendedSince, appealAccepted: pendingAppeal, severity: 'high' }, context);
        return { suspended: false };
      },

      // Which accounts' emails aren't verified, for the organisers' player list
      'player.emailStatus': async (payload, context) => {
        await requireOrganiser(context, 'useradmin');
        const ids = (await players().get()).docs.map(doc => doc.id);
        const unverified = [];
        for (let i = 0; authAdmin && authAdmin.getUsers && i < ids.length; i += 100) {
          const batch = ids.slice(i, i + 100);
          const { users } = await authAdmin.getUsers(batch.map(uid => ({ uid })));
          const found = new Map(users.map(user => [user.uid, user]));
          unverified.push(...batch.filter(uid => found.has(uid) && !emailStatus(found.get(uid))));
        }
        const overrides = await db.collection('verifiedAccounts').get();
        return { unverified, verifiedByOrganiser: overrides.docs.map(doc => doc.id) };
      },

      // A testing account, or one whose email can't be used: only with a passkey check and a reason
      'player.setVerified': async (payload, context) => {
        const why = await requirePlayerAction(context, 'account', payload);
        const userId = payload.playerId;
        if (userId === context.uid) throw new ApiError('invalid-argument', 'You can\'t verify your own account');
        const verified = Boolean(payload.verified);
        const ref = db.collection('verifiedAccounts').doc(userId);
        const player = await getPlayer(userId);
        await changeIntents.expect('verifiedAccounts', userId);
        if (verified) await ref.set({ by: context.uid, at: Date.now(), reason: why });
        else await ref.delete();
        await audit.log({ type: verified ? 'account_verified' : 'account_unverified', userId: context.uid, targetUserId: userId,
          reason: why, severity: 'high' }, context);
        return { verified };
      },

      'player.appealReply': async ({ playerId, response }, context) => {
        await requireOrganiser(context, 'useradmin');
        const text = String(response || '').trim();
        if (text.length < REASON_MIN) throw new ApiError('invalid-argument', 'Write a reply the player will see (at least a few words)');
        const ref = db.collection('suspensions').doc(String(playerId || ''));
        const doc = await ref.get();
        const appeals = doc.exists ? [...(doc.data().appeals || [])] : [];
        const last = appeals[appeals.length - 1];
        if (!last || last.status !== 'pending') throw new ApiError('failed-precondition', 'There\'s no appeal waiting for a reply');
        appeals[appeals.length - 1] = { ...last, status: 'rejected', response: text.slice(0, 1000), respondedAt: Date.now(), respondedBy: context.uid };
        await changeIntents.expect('suspensions', String(playerId));
        await ref.update({ appeals });
        await audit.log({ type: 'appeal_rejected', userId: context.uid, targetUserId: playerId, response: text.slice(0, 1000), severity: 'high' }, context);
        return { status: 'rejected' };
      },

      'device.register': async ({ publicKey, platform, proof, signedAt }, context) => {
        if (!publicKey || publicKey.kty !== 'EC' || publicKey.crv !== 'P-256' || !publicKey.x || !publicKey.y) {
          throw new ApiError('invalid-argument', 'Not a device key');
        }
        if (!DEVICE_PLATFORMS.includes(platform)) throw new ApiError('invalid-argument', 'Unknown platform');
        if (typeof signedAt !== 'number' || Math.abs(Date.now() - signedAt) > DEVICE_PROOF_MS) throw new ApiError('invalid-argument', 'The device\'s clock is out');
        const key = { kty: 'EC', crv: 'P-256', x: String(publicKey.x), y: String(publicKey.y) };
        const deviceId = await deviceIdOf(key);
        // The device proves it holds the key, so nobody can register someone else's device
        if (!(await verifySignature(key, `register:${context.uid}:${deviceId}:${signedAt}`, String(proof || '')))) {
          throw new ApiError('permission-denied', 'The device couldn\'t prove its key');
        }
        const ref = devices().doc(deviceId);
        const doc = await ref.get();
        const data = doc.exists ? doc.data() : { publicKey: key, platform, firstSeenAt: Date.now(), userIds: [], users: {} };
        const now = Date.now();
        const isNew = !(data.userIds || []).includes(context.uid);
        const users = { ...(data.users || {}) };
        // Seen again: a retired device is back in use
        users[context.uid] = { ...(users[context.uid] || { firstSeenAt: now, name: null }), lastSeenAt: now, retiredAt: null };
        const userIds = isNew ? [...(data.userIds || []), context.uid] : data.userIds;
        await ref.set({ ...data, platform: data.platform || platform, userIds, users });
        if (isNew) {
          await audit.log({ type: 'device_registered', userId: context.uid, deviceId, platform: data.platform || platform,
            sharedWith: userIds.filter(id => id !== context.uid) }, context);
        }
        return { deviceId };
      },

      'device.list': async (payload, context) => ({
        devices: (await devicesOf(context.uid)).map(({ otherAccounts, ...d }) => d)   // never who else uses it
      }),

      'device.rename': async ({ deviceId, name }, context) => {
        const label = String(name || '').trim().slice(0, 40);
        if (label && !checkContent(label).ok) throw new ApiError('invalid-argument', 'That name isn\'t allowed');
        const { ref, data } = await ownDevice(context.uid, deviceId);
        await ref.update({ users: { ...data.users, [context.uid]: { ...data.users[context.uid], name: label || null } } });
        return { name: label || null };
      },

      'device.retire': async ({ deviceId }, context) => {
        const { ref, data } = await ownDevice(context.uid, deviceId);
        await ref.update({ users: { ...data.users, [context.uid]: { ...data.users[context.uid], retiredAt: Date.now() } } });
        await audit.log({ type: 'device_retired', userId: context.uid, deviceId }, context);
        return { retired: true };
      },

      'account.status': async (payload, context) => {
        const doc = await db.collection('suspensions').doc(context.uid).get();
        if (!doc.exists) return { suspended: false, verified: await isVerified(context.uid), signingUp: await isSigningUp(context.uid) };
        const { since, message, appeals = [] } = doc.data();
        return {
          suspended: true,
          since: since || null,
          message: message || 'Your account has been suspended by the organisers.',
          // What the player wrote and the replies, never the organisers' internal reason or who they are
          appeals: appeals.map(a => ({ text: a.text, submittedAt: a.submittedAt, status: a.status, response: a.response || null, respondedAt: a.respondedAt || null })),
          appealsLeft: Math.max(0, MAX_APPEALS - appeals.length)
        };
      },

      'account.appeal': async ({ text }, context) => {
        const appealText = String(text || '').trim();
        if (appealText.length < 10) throw new ApiError('invalid-argument', 'Say why the suspension should be lifted (at least a sentence)');
        if (appealText.length > APPEAL_MAX) throw new ApiError('invalid-argument', `Appeals can be up to ${APPEAL_MAX} characters`);
        const ref = db.collection('suspensions').doc(context.uid);
        const doc = await ref.get();
        if (!doc.exists) throw new ApiError('failed-precondition', 'Your account isn\'t suspended');
        const appeals = doc.data().appeals || [];
        if (appeals.some(a => a.status === 'pending')) throw new ApiError('failed-precondition', 'Your appeal is waiting for a reply');
        if (appeals.length >= MAX_APPEALS) throw new ApiError('failed-precondition', 'You\'ve used all your appeals for this suspension');
        await changeIntents.expect('suspensions', context.uid);
        await ref.update({ appeals: [...appeals, { text: appealText, submittedAt: Date.now(), status: 'pending' }] });
        const player = await getPlayer(context.uid);
        await audit.log({ type: 'appeal_submitted', userId: context.uid, userName: player.name || null, appealText, appealNumber: appeals.length + 1 }, context);
        return { status: 'pending' };
      },

      'organiser.status': async (payload, context) => {
        const adminDoc = await db.collection('admins').doc(context.uid).get();
        if (!adminDoc.exists) return { admin: false, hasPasskey: false, canEnrol: false, session: null };
        const session = await organiserSession(context);
        return {
          admin: true,
          roles: rolesOf(adminDoc.data()),
          areas: await organiserAreas(context.uid).then(a => (a ? { areaIds: a.areaIds, names: a.names } : null)),
          hasPasskey: viaEngine(context)
            ? (await approvedEnginePasskeys(context.uid, adminDoc.data())).length > 0
            : (await passkeysOf(context.uid)).length > 0,
          canEnrol: millis(adminDoc.data().passkeyEnrolUntil) > Date.now(),
          session: session ? { expiresAt: session.expiresAt } : null
        };
      },

      // --- Organisers, managed by super admins (passkey for that player, and a reason) ---

      'organiser.list': async (payload, context) => {
        await requireOrganiser(context, 'superadmin');
        const snap = await db.collection('admins').get();
        const organisers = [];
        for (const doc of snap.docs) {
          organisers.push({
            uid: doc.id,
            name: (await getPlayer(doc.id)).name || null,
            roles: rolesOf(doc.data()),
            areaIds: doc.data().areaIds || [],
            // On the engine's site only approved engine passkeys count (the game's own don't work there)
            hasPasskey: viaEngine(context)
              ? (await approvedEnginePasskeys(doc.id, doc.data())).length > 0
              : (await passkeysOf(doc.id)).length > 0,
            enrolUntil: millis(doc.data().passkeyEnrolUntil),
            emailVerified: Boolean(await emailVerifiedBy(doc.id))
          });
        }
        return { organisers };
      },

      // Adds an organiser, or changes the levels of one. A new one can add their first passkey for the next 30 minutes
      'organiser.set': async (payload, context) => {
        const why = await requirePlayerAction(context, 'account', payload, 'superadmin');
        const userId = payload.playerId;
        assertNotSelf(userId, context);
        const roles = [...new Set(payload.roles || [])];
        if (!roles.length || roles.some(role => !ORGANISER_ROLES[role])) throw new ApiError('invalid-argument', 'Choose at least one level');
        // Areas limit where a quest admin can set up quests (none: anywhere)
        const areaIds = await checkAreaIds(payload.areaIds);
        if (areaIds.length && roles.includes('superadmin')) {
          throw new ApiError('invalid-argument', 'A super admin works everywhere: untick the areas or the super admin level');
        }
        if (!(await players().doc(userId).get()).exists) throw new ApiError('not-found', 'No such player');
        if (!(await emailVerifiedBy(userId))) {
          throw new ApiError('failed-precondition', 'They need a verified email of their own first (the emailed link, or Google or Apple sign-in)', { reason: 'needs-verified-email' });
        }
        const ref = db.collection('admins').doc(userId);
        const existing = await ref.get();
        const before = existing.exists ? rolesOf(existing.data()) : null;
        const previousAreaIds = existing.exists ? existing.data().areaIds || [] : null;
        if (before && before.includes('superadmin') && !roles.includes('superadmin')) await assertAnotherSuperAdmin(userId);
        const enrolUntil = Date.now() + ENROL_WINDOW_MS;
        await changeIntents.expect('admins', userId);
        await ref.set({ roles, areaIds, updatedBy: context.uid, updatedAt: Date.now(), ...(existing.exists ? {} : { passkeyEnrolUntil: enrolUntil }) }, { merge: true });
        await audit.log({ type: existing.exists ? 'admin_changed' : 'admin_granted', userId: context.uid, targetUserId: userId,
          roles, previousRoles: before, areaIds, previousAreaIds,
          reason: why, severity: 'high' }, context);
        return { roles, areaIds };
      },

      'organiser.remove': async (payload, context) => {
        const why = await requirePlayerAction(context, 'account', payload, 'superadmin');
        const userId = payload.playerId;
        assertNotSelf(userId, context);
        const ref = db.collection('admins').doc(userId);
        const existing = await ref.get();
        if (!existing.exists) return { removed: false };
        const before = rolesOf(existing.data());
        if (before.includes('superadmin')) await assertAnotherSuperAdmin(userId);
        await changeIntents.expect('admins', userId);
        await ref.delete();
        await db.collection('organiserSessions').doc(userId).delete();
        // Coming back means enrolling again
        for (const key of await passkeysOf(userId)) {
          await changeIntents.expect('passkeys', key.id);
          await db.collection('passkeys').doc(key.id).delete();
        }
        await audit.log({ type: 'admin_removed', userId: context.uid, targetUserId: userId, previousRoles: before, reason: why, severity: 'high' }, context);
        return { removed: true };
      },

      // Only for an organiser with no passkey: one who has one adds another with it
      'organiser.openEnrolment': async (payload, context) => {
        const why = await requirePlayerAction(context, 'account', payload, 'superadmin');
        const userId = payload.playerId;
        assertNotSelf(userId, context);
        const ref = db.collection('admins').doc(userId);
        if (!(await ref.get()).exists) throw new ApiError('not-found', 'They aren\'t an organiser');
        // On the engine's site, a passkey made with the game before doesn't count: that's who this moves over
        const usable = viaEngine(context) ? await approvedEnginePasskeys(userId) : await passkeysOf(userId);
        if (usable.length) throw new ApiError('failed-precondition', 'They already have a passkey');
        const until = Date.now() + ENROL_WINDOW_MS;
        await changeIntents.expect('admins', userId);
        await ref.set({ passkeyEnrolUntil: until }, { merge: true });
        await audit.log({ type: 'passkey_enrolment_opened', userId: context.uid, targetUserId: userId, until, reason: why, severity: 'high' }, context);
        return { until };
      },

      'profile.setPublic': async (payload, context) => {
        const update = {};
        for (const field of PUBLIC_FIELDS) {
          if (!(field.key in payload)) continue;
          const value = String(payload[field.key] == null ? '' : payload[field.key]).trim();
          if (value.length > field.max) throw new ApiError('invalid-argument', `${field.label}: up to ${field.max} characters`);
          const check = value ? checkContent(value) : { ok: true };
          if (!check.ok) throw new ApiError('invalid-argument', `${field.label}: that wording isn't allowed (no swearing, slurs or sexual terms)`);
          update[field.key] = value || null;
          if (check.questionable && alerts) {
            await alerts.raise({ key: `profile:${context.uid}:${field.key}:${value.toLowerCase()}`, type: 'questionable_profile', severity: 'info',
              title: `Questionable ${field.label.toLowerCase()}`, detail: value.slice(0, 200), subject: { kind: 'player', id: context.uid } });
          }
        }
        if (!Object.keys(update).length) return {};
        await players().doc(context.uid).set(update, { merge: true });
        await audit.log({ type: 'profile_change', userId: context.uid, changedFields: Object.keys(update).sort() }, context);
        return update;
      },

      'profile.share': async ({ field, value }, context) => {
        const spec = privateField(field);
        if (!spec) throw new ApiError('invalid-argument', 'Unknown detail');
        const text = value == null || String(value).trim() === '' ? null : String(value).trim();
        if (text) {
          if (text.length > spec.max) throw new ApiError('invalid-argument', `${spec.label}: too long`);
          if (spec.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new ApiError('invalid-argument', `${spec.label}: use a date`);
          if (spec.type === 'number' && !/^\d{1,3}$/.test(text)) throw new ApiError('invalid-argument', `${spec.label}: use a number`);
          if (['text', 'textarea'].includes(spec.type) && !checkContent(text).ok) {
            throw new ApiError('invalid-argument', `${spec.label}: that wording isn't allowed`);
          }
        }
        const player = await getPlayer(context.uid);
        const shared = { ...(player.shared || {}) };
        if (text) shared[field] = text;
        else delete shared[field];
        await players().doc(context.uid).set({ shared }, { merge: true });
        // Only which detail, never its value
        await audit.log({ type: 'profile_share', userId: context.uid, field, shared: Boolean(text) }, context);
        return { field, shared: Boolean(text) };
      },

      'passkey.list': async (payload, context) => {
        await requireAdminUser(context);
        const keys = viaEngine(context) ? await approvedEnginePasskeys(context.uid) : await passkeysOf(context.uid);
        return { passkeys: keys.map(k => ({ id: k.id, label: k.label || 'Passkey', createdAt: k.createdAt, lastUsedAt: k.lastUsedAt || null })) };
      },

      'passkey.registerOptions': async ({ grantId }, context) => {
        await requireAdminUser(context);
        if (viaEngine(context)) refuseHere();
        const { rpID } = relyingParty(context);
        const existing = await passkeysOf(context.uid);
        if (existing.length) {
          // Adding another passkey needs the existing one, so a stolen login can't add its own
          if (!(await checkGrant(grantId, context.uid, 'passkey'))) {
            throw new ApiError('permission-denied', 'Confirm with your existing passkey first', { reason: 'step-up-required' });
          }
        } else {
          // The first passkey: only while a project owner has opened enrolment for this organiser
          const adminDoc = await db.collection('admins').doc(context.uid).get();
          if (millis(adminDoc.data().passkeyEnrolUntil) <= Date.now()) {
            throw new ApiError('failed-precondition', 'Ask a super admin to open passkey enrolment for your account first', { reason: 'enrolment-closed' });
          }
          if (!context.token || !context.token.authTime || Date.now() - context.token.authTime > RECENT_SIGN_IN_MS) {
            throw new ApiError('failed-precondition', 'Sign out and in again, then add your passkey within 10 minutes', { reason: 'recent-sign-in-required' });
          }
        }
        const player = await getPlayer(context.uid);
        const options = await lib.generateRegistrationOptions({
          rpName: webauthn.rpName || 'Patch Quest',
          rpID,
          userName: (context.token && context.token.email) || player.name || context.uid,
          userDisplayName: player.name || 'Organiser',
          userID: new TextEncoder().encode(context.uid),
          attestationType: 'none',
          excludeCredentials: existing.map(k => ({ id: k.id, transports: k.transports || [] })),
          authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' }
        });
        const challengeId = await saveChallenge(context.uid, 'register', options.challenge, rpID);
        return { challengeId, options };
      },

      'passkey.register': async ({ challengeId, response, label }, context) => {
        await requireAdminUser(context);
        if (viaEngine(context)) refuseHere();
        const { origin, rpID } = relyingParty(context);
        const challenge = await takeChallenge(challengeId, context.uid, 'register');
        let result;
        try {
          result = await lib.verifyRegistrationResponse({
            response, expectedChallenge: challenge.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true
          });
        } catch (error) {
          throw new ApiError('invalid-argument', `The passkey could not be checked: ${error.message}`);
        }
        if (!result.verified) throw new ApiError('permission-denied', 'The passkey could not be verified');
        const { credential, credentialDeviceType, credentialBackedUp } = result.registrationInfo;
        const first = (await passkeysOf(context.uid)).length === 0;
        if (first) {
          // Enrolment is used up by the first passkey (later ones need that passkey)
          const adminDoc = await db.collection('admins').doc(context.uid).get();
          if (millis(adminDoc.data().passkeyEnrolUntil) <= Date.now()) {
            throw new ApiError('failed-precondition', 'Passkey enrolment has closed: ask a project owner to open it again', { reason: 'enrolment-closed' });
          }
          await changeIntents.expect('admins', context.uid);
          await db.collection('admins').doc(context.uid).update({ passkeyEnrolUntil: FieldValue.delete() });
        }
        await changeIntents.expect('passkeys', credential.id);
        await db.collection('passkeys').doc(credential.id).set({
          uid: context.uid,
          publicKey: Buffer.from(credential.publicKey).toString('base64url'),
          counter: credential.counter || 0,
          transports: credential.transports || [],
          deviceType: credentialDeviceType || null,
          backedUp: Boolean(credentialBackedUp),
          label: String(label || 'Passkey').slice(0, 60),
          rpID,
          createdAt: Date.now()
        });
        await audit.log({ type: 'passkey_added', userId: context.uid, passkeyId: credential.id, label: String(label || 'Passkey').slice(0, 60),
          firstPasskey: first, severity: 'high' }, context);
        return { id: credential.id };
      },

      'passkey.remove': async ({ id, grantId }, context) => {
        await requireAdminUser(context);
        if (!(await checkGrant(grantId, context.uid, 'passkey'))) {
          throw new ApiError('permission-denied', 'Confirm with your passkey first', { reason: 'step-up-required' });
        }
        if (viaEngine(context)) {
          // Withdraws the approval; the engine keeps the passkey for signing in (removed there, it goes from here too)
          const adminRef = db.collection('admins').doc(context.uid);
          const approved = (await adminRef.get()).data().enginePasskeys || [];
          if (!approved.includes(String(id || ''))) throw new ApiError('not-found', 'No such passkey');
          await changeIntents.expect('admins', context.uid);
          await adminRef.update({ enginePasskeys: approved.filter(k => k !== String(id)) });
          await audit.log({ type: 'passkey_removed', userId: context.uid, passkeyId: String(id), via: 'identity-engine', severity: 'high' }, context);
          return { removed: true };
        }
        const ref = db.collection('passkeys').doc(String(id || ''));
        const doc = await ref.get();
        if (!doc.exists || doc.data().uid !== context.uid) throw new ApiError('not-found', 'No such passkey');
        await changeIntents.expect('passkeys', doc.id);
        await ref.delete();
        await audit.log({ type: 'passkey_removed', userId: context.uid, passkeyId: doc.id, severity: 'high' }, context);
        return { removed: true };
      },

      'stepUp.options': async (payload, context) => {
        const { purpose } = payload;
        await requireAdminUser(context);
        if (viaEngine(context)) refuseHere();
        if (!STEP_UP_PURPOSES.includes(purpose)) throw new ApiError('invalid-argument', 'Unknown purpose');
        const target = TARGETED_PURPOSES.includes(purpose) ? String(payload.target || '') : null;
        if (TARGETED_PURPOSES.includes(purpose) && !target) throw new ApiError('invalid-argument', 'Which player is this for?');
        const { rpID } = relyingParty(context);
        const keys = (await passkeysOf(context.uid)).filter(k => !k.rpID || k.rpID === rpID);
        if (!keys.length) throw new ApiError('failed-precondition', 'Add a passkey first (the Your passkeys tab)', { reason: 'no-passkey' });
        const options = await lib.generateAuthenticationOptions({
          rpID,
          allowCredentials: keys.map(k => ({ id: k.id, transports: k.transports || [] })),
          userVerification: 'required'
        });
        const challengeId = await saveChallenge(context.uid, `stepUp:${purpose}`, options.challenge, rpID, target);
        return { challengeId, options };
      },

      'stepUp.verify': async ({ challengeId, response, purpose }, context) => {
        await requireAdminUser(context);
        if (viaEngine(context)) refuseHere();
        if (!STEP_UP_PURPOSES.includes(purpose)) throw new ApiError('invalid-argument', 'Unknown purpose');
        const { origin, rpID } = relyingParty(context);
        const challenge = await takeChallenge(challengeId, context.uid, `stepUp:${purpose}`);
        const keyRef = db.collection('passkeys').doc(String((response && response.id) || ''));
        const key = await keyRef.get();
        if (!key.exists || key.data().uid !== context.uid) throw new ApiError('permission-denied', 'That passkey is not registered to you');
        let result;
        try {
          result = await lib.verifyAuthenticationResponse({
            response,
            expectedChallenge: challenge.challenge,
            expectedOrigin: origin,
            expectedRPID: rpID,
            requireUserVerification: true,
            credential: {
              id: key.id,
              publicKey: new Uint8Array(Buffer.from(key.data().publicKey, 'base64url')),
              counter: key.data().counter || 0,
              transports: key.data().transports || []
            }
          });
        } catch (error) {
          await audit.log({ type: 'step_up_failed', userId: context.uid, purpose, error: error.message, severity: 'high' }, context);
          throw new ApiError('permission-denied', 'The passkey check failed');
        }
        if (!result.verified) {
          await audit.log({ type: 'step_up_failed', userId: context.uid, purpose, severity: 'high' }, context);
          throw new ApiError('permission-denied', 'The passkey check failed');
        }
        await keyRef.update({ counter: result.authenticationInfo.newCounter, lastUsedAt: Date.now() });
        return issueGrant(context, purpose, challenge.target || null, key.id);
      },

      // The engine's grant (Identity Engine on this site) becomes the game's grant or organiser session
      'stepUp.redeem': async (payload, context) => {
        await requireAdminUser(context);
        if (!viaEngine(context)) throw new ApiError('failed-precondition', 'Identity Engine isn\'t used here', { reason: 'no-identity-engine' });
        const { purpose } = payload;
        if (!STEP_UP_PURPOSES.includes(purpose)) throw new ApiError('invalid-argument', 'Unknown purpose');
        const target = TARGETED_PURPOSES.includes(purpose) ? String(payload.target || '') : null;
        if (TARGETED_PURPOSES.includes(purpose) && !target) throw new ApiError('invalid-argument', 'Which player is this for?');
        const taken = await engineStepUp.takeGrant(context.uid, {
          grantId: payload.grantId, purpose, target, authTime: (context.token && context.token.authTime) || null
        });
        if (!taken) {
          await audit.log({ type: 'step_up_failed', userId: context.uid, purpose, via: 'identity-engine', severity: 'high' }, context);
          throw new ApiError('permission-denied', 'Confirm with your passkey first', { reason: 'step-up-required' });
        }
        const approved = (await db.collection('admins').doc(context.uid).get()).data().enginePasskeys || [];
        if (!approved.includes(taken.passkeyId)) {
          await audit.log({ type: 'step_up_failed', userId: context.uid, purpose, passkeyId: taken.passkeyId, via: 'identity-engine', reason: 'not approved', severity: 'high' }, context);
          throw new ApiError('permission-denied', 'That passkey isn\'t set up for organiser tools: add it under Your passkeys', { reason: 'passkey-not-approved' });
        }
        return issueGrant(context, purpose, target, taken.passkeyId, { via: 'identity-engine', engineGrantId: taken.grantId });
      },

      // Approves an engine passkey for organiser tools: the passkey proves itself (an engine grant
      // for 'organiser'), and the game's rules for adding one apply, as they did to its own passkeys
      'passkey.adopt': async ({ grantId }, context) => {
        await requireAdminUser(context);
        if (!viaEngine(context)) throw new ApiError('failed-precondition', 'Identity Engine isn\'t used here', { reason: 'no-identity-engine' });
        const adminRef = db.collection('admins').doc(context.uid);
        const adminData = (await adminRef.get()).data();
        const approved = Array.isArray(adminData.enginePasskeys) ? adminData.enginePasskeys : [];
        const enrolling = millis(adminData.passkeyEnrolUntil) > Date.now();
        if (enrolling && (!context.token || !context.token.authTime || Date.now() - context.token.authTime > RECENT_SIGN_IN_MS)) {
          throw new ApiError('failed-precondition', 'Sign out and in again, then add your passkey within 10 minutes', { reason: 'recent-sign-in-required' });
        }
        if (!enrolling && !approved.length) {
          throw new ApiError('failed-precondition', 'Ask a super admin to open passkey enrolment for your account first', { reason: 'enrolment-closed' });
        }
        const taken = await engineStepUp.takeGrant(context.uid, { grantId, purpose: 'organiser', target: null, authTime: (context.token && context.token.authTime) || null });
        if (!taken) throw new ApiError('permission-denied', 'Confirm with the passkey you\'re adding', { reason: 'step-up-required' });
        // Outside enrolment, a passkey already approved here must have agreed to adding this one
        if (!enrolling && !approved.includes(taken.passkeyId) && !approved.includes(taken.approvedBy)) {
          throw new ApiError('permission-denied', 'Add the new passkey after confirming with one already set up for organiser tools', { reason: 'not-approved-by-organiser-passkey' });
        }
        if (!approved.includes(taken.passkeyId)) {
          await changeIntents.expect('admins', context.uid);
          await adminRef.update({ enginePasskeys: [...approved, taken.passkeyId], ...(enrolling ? { passkeyEnrolUntil: FieldValue.delete() } : {}) });
          await audit.log({ type: 'passkey_added', userId: context.uid, passkeyId: taken.passkeyId, via: 'identity-engine', firstPasskey: approved.length === 0,
            ...(taken.approvedBy ? { approvedBy: taken.approvedBy } : {}), severity: 'high' }, context);
        }
        // The passkey just confirmed it's them: the organiser tools open with it
        const { expiresAt } = await issueGrant(context, 'organiser', null, taken.passkeyId, { via: 'identity-engine', engineGrantId: taken.grantId });
        return { id: taken.passkeyId, session: { expiresAt } };
      },

      'team.create': withPlayer(async (data, userId, player, log) => {
        await assertVerified(userId);
        const name = String(data.name || '').trim();
        const check = validateTeamName(name);
        if (!check.valid) throw new ApiError('invalid-argument', check.error);
        const taken = (await teams().get()).docs
          .some(doc => !doc.data().dissolved && String(doc.data().name || '').toLowerCase() === name.toLowerCase());
        if (taken) throw new ApiError('already-exists', 'A team with that name already exists');
        await leaveCurrentTeam(userId, player);
        const ref = await teams().add({
          name, captainId: userId, founder: userId, joinPolicy: data.joinPolicy === 'invite' ? 'invite' : 'open',
          createdAt: new Date().toISOString()
        });
        await joinTeam(userId, { id: ref.id });
        await log('team_create', userId, { newTeamId: ref.id, teamName: name });
        await flagName('team', ref.id, name);
        return { teamId: ref.id };
      }),

      'team.adminCreate': async ({ name: rawName, joinPolicy, captainId }, context) => {
        await requireOrganiser(context, 'teamadmin');
        const name = String(rawName || '').trim();
        const check = validateTeamName(name);
        if (!check.valid) throw new ApiError('invalid-argument', check.error);
        const taken = (await teams().get()).docs
          .some(doc => !doc.data().dissolved && String(doc.data().name || '').toLowerCase() === name.toLowerCase());
        if (taken) throw new ApiError('already-exists', 'A team with that name already exists');
        if (joinPolicy === 'invite' && !captainId) {
          throw new ApiError('invalid-argument', 'An invite-only team needs a captain to send the invitations');
        }
        let captain = null;
        if (captainId) {
          const doc = await players().doc(String(captainId)).get();
          if (!doc.exists) throw new ApiError('not-found', 'That player no longer exists');
          captain = { id: doc.id, ...doc.data() };
          await leaveCurrentTeam(captain.id, captain);
        }
        const ref = await teams().add({
          name, captainId: captain ? captain.id : null, founder: captain ? captain.id : null,
          joinPolicy: joinPolicy === 'invite' ? 'invite' : 'open', createdAt: new Date().toISOString(), createdBy: context.uid
        });
        if (captain) await joinTeam(captain.id, { id: ref.id });
        await logTeamEvent('team_create', context.uid, { newTeamId: ref.id, teamName: name, byOrganiser: true, captainId: captain ? captain.id : null }, context);
        await flagName('team', ref.id, name);
        return { teamId: ref.id };
      },

      'team.adminDissolve': async ({ teamId, reason }, context) => {
        await requireOrganiser(context, 'teamadmin');
        const team = await loadTeam(teamId);
        const why = String(reason || '').trim().slice(0, 300) || 'dissolved by an organiser';
        await dissolve(team.id, context.uid, `organiser: ${why}`);
        await logTeamEvent('team_admin_dissolve', context.uid, { dissolvedTeamId: team.id, teamName: team.name, reason: why, severity: 'high' }, context);
        return { dissolved: true };
      },

      // Paid features (e.g. captains' team quests) for this team; nothing is charged yet
      'team.adminSetPaid': async ({ teamId, paid, reason }, context) => {
        await requireOrganiser(context, 'teamadmin');
        const team = await loadTeam(teamId);
        const why = String(reason || '').trim().slice(0, 300);
        if (why.length < 5) throw new ApiError('invalid-argument', 'Say why (a few words)');
        await teams().doc(team.id).update({ paid: Boolean(paid) });
        await logTeamEvent('team_paid', context.uid, { paidTeamId: team.id, teamName: team.name, paid: Boolean(paid), reason: why }, context);
        return { paid: Boolean(paid) };
      },

      'team.join': withPlayer(async (data, userId, player, log) => {
        await assertVerified(userId);
        const team = await loadTeam(data.teamId);
        if (player.teamId === team.id) return { teamId: team.id };
        if (team.joinPolicy === 'invite') {
          const invited = await invites().where('toUserId', '==', userId).where('status', '==', 'pending').get();
          if (!invited.docs.some(doc => doc.data().teamId === team.id)) {
            throw new ApiError('permission-denied', `${team.name} is invite only: ask the captain to invite you`);
          }
        }
        await assertRoom(team);
        const fromTeamId = player.teamId || null;
        await leaveCurrentTeam(userId, player);
        await joinTeam(userId, team);
        await log('team_change', userId, { fromTeamId, toTeamId: team.id, toTeamName: team.name });
        return { teamId: team.id };
      }),

      'team.leave': withPlayer(async (data, userId, player, log) => {
        if (!player.teamId) return { teamId: null };
        const fromTeamId = player.teamId;
        await leaveCurrentTeam(userId, player);
        await log('team_change', userId, { fromTeamId, toTeamId: null });
        return { teamId: null };
      }),

      'team.invite': withPlayer(async (data, userId, player, log) => {
        const team = await loadTeam(player.teamId);
        requireCaptain(team, userId);
        const target = await players().doc(String(data.toUserId || '')).get();
        if (!target.exists) throw new ApiError('not-found', 'That player no longer exists');
        if (target.data().teamId === team.id) throw new ApiError('already-exists', `${target.data().name || 'They'} is already in your team`);
        const pending = await invites().where('toUserId', '==', target.id).where('status', '==', 'pending').get();
        if (pending.docs.some(doc => doc.data().teamId === team.id)) return { invited: true };
        await assertRoom(team);
        await invites().add({
          teamId: team.id, teamName: team.name, fromUserId: userId, fromName: player.name || null,
          toUserId: target.id, toName: target.data().name || null, status: 'pending', createdAt: Date.now()
        });
        await log('team_invite', userId, { invitedUserId: target.id, invitedName: target.data().name || null });
        return { invited: true };
      }),

      'team.cancelInvite': withPlayer(async (data, userId, player, log) => {
        const ref = invites().doc(String(data.inviteId || ''));
        const invite = await ref.get();
        if (!invite.exists || invite.data().status !== 'pending') return { cancelled: true };
        const team = await loadTeam(invite.data().teamId);
        if (captainOf(team) !== userId && invite.data().fromUserId !== userId) {
          throw new ApiError('permission-denied', 'Only the team captain can cancel invitations');
        }
        await ref.update({ status: 'cancelled', respondedAt: Date.now() });
        return { cancelled: true };
      }),

      'team.respond': withPlayer(async (data, userId, player, log) => {
        const ref = invites().doc(String(data.inviteId || ''));
        const invite = await ref.get();
        if (!invite.exists || invite.data().toUserId !== userId) throw new ApiError('not-found', 'That invitation no longer exists');
        if (invite.data().status !== 'pending') throw new ApiError('failed-precondition', 'That invitation has already been answered or cancelled');
        if (!data.accept) {
          await ref.update({ status: 'declined', respondedAt: Date.now() });
          return { teamId: player.teamId || null };
        }
        await assertVerified(userId);
        const team = await loadTeam(invite.data().teamId);
        await assertRoom(team);
        const fromTeamId = player.teamId || null;
        await leaveCurrentTeam(userId, player);
        await joinTeam(userId, team);
        await ref.update({ status: 'accepted', respondedAt: Date.now() });
        await log('team_change', userId, { fromTeamId, toTeamId: team.id, toTeamName: team.name, viaInvite: true });
        return { teamId: team.id };
      }),

      'team.remove': withPlayer(async (data, userId, player, log) => {
        const team = await loadTeam(player.teamId);
        requireCaptain(team, userId);
        if (data.userId === userId) throw new ApiError('invalid-argument', 'Captains leave with "Leave team" (after handing over), not by removing themselves');
        const member = await players().doc(String(data.userId || '')).get();
        if (!member.exists || member.data().teamId !== team.id) throw new ApiError('not-found', 'That player is not in your team');
        await member.ref.set({ teamId: null, teamJoinedAt: null }, { merge: true });
        await teamShareLeft(member.id);
        await log('team_remove_member', userId, { removedUserId: member.id, removedName: member.data().name || null });
        return { removed: true };
      }),

      'team.makeCaptain': withPlayer(async (data, userId, player, log) => {
        const team = await loadTeam(player.teamId);
        requireCaptain(team, userId);
        const member = await players().doc(String(data.userId || '')).get();
        if (!member.exists || member.data().teamId !== team.id) throw new ApiError('not-found', 'That player is not in your team');
        await teams().doc(team.id).update({ captainId: member.id });
        await log('team_captain', userId, { newCaptainId: member.id, newCaptainName: member.data().name || null });
        return { captainId: member.id };
      }),

      'team.setPolicy': withPlayer(async (data, userId, player, log) => {
        const team = await loadTeam(player.teamId);
        requireCaptain(team, userId);
        const joinPolicy = data.joinPolicy === 'invite' ? 'invite' : 'open';
        await teams().doc(team.id).update({ joinPolicy });
        await log('team_policy', userId, { joinPolicy });
        return { joinPolicy };
      }),

      'team.dissolve': withPlayer(async (data, userId, player, log) => {
        const team = await loadTeam(player.teamId);
        requireCaptain(team, userId);
        await dissolve(team.id, userId, 'dissolved by captain');
        return { dissolved: true };
      })
    }
  });

  return {
    api, getPlayer, getPlayers, teamOf, membersOf, addTotals, isAdmin, requireOrganiser, organiserSession, checkGrant, privateEnvelopes, organiserAreas, playerFile,
    onAccountDelete(hook) { deleteHooks.push(hook); },
    onTeamJoined(hook) { teamJoinHooks.push(hook); },
    onPlayerFile(name, load) { fileSources.push([name, load]); },
    verifyActivitySignature,
    privacyZones,
    isSuspended,
    isVerified,
    assertVerified,
    refuseUnverifiedOrganiser,
    assertActive
  };
}

export { createIdentityService };
