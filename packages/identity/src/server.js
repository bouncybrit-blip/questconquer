/**
 * Identity service (server): player profiles, teams, captains, invitations and roles.
 *
 * API identity v1 (operations, all for signed-in players):
 *   team.create { name, joinPolicy }     → { teamId }      the creator becomes captain
 *   team.join { teamId }                 → { teamId }      open teams, or invite-only teams you're invited to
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
 *
 * Questionable (cheeky but allowed) nicknames and team names raise an alert for organisers.
 *
 *   profile.checkIn {}                   → { nicknameNeeded }  on every sign-in: records the account's
 *                                         email and real name in the encrypted private profile; clears a
 *                                         nickname that is the real name or breaks the name rules
 *   profile.setNickname { name }         → { name }   checked against the name rules (names.js)
 *   profile.delete { confirm: 'DELETE' } → { deleted }   the player deletes their account (App Store rule
 *                                         5.1.1(v)): needs a sign-in in the last 10 minutes; captains hand
 *                                         over first; organisers have their rights removed first. Other
 *                                         engines remove their part through onAccountDelete hooks; the
 *                                         sign-in account itself goes last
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
 *   stepUp.options { purpose }           → { challengeId, options }
 *   stepUp.verify { challengeId, response, purpose } → { grantId, expiresAt }   a grant for 5 minutes
 *                                          ('organiser': a session for 30 minutes)
 *
 * Other engines use the service directly (same server): getPlayer, getPlayers, teamOf, membersOf,
 * isAdmin, requireOrganiser, checkGrant, privateEnvelope, addTotals, onAccountDelete(async uid => …) (running totals such as quest points or a team's
 * land score, inside their transaction).
 *
 * Storage: players/{userId} (public: nickname, presence, teamId, totals), identityPrivate/{userId}
 * (encrypted: email, real name, sign-in details), teams, invites, admins (set in the console),
 * passkeys, webauthnChallenges, stepUpGrants, organiserSessions. The last four and identityPrivate are
 * server-only.
 */

import * as webauthnLibrary from '@simplewebauthn/server';
import { ApiError, defineApi } from '@questconquer/platform';
import { captainOf, validateTeamName } from './teams.js';
import { validateNickname, isQuestionableName } from './names.js';

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const GRANT_TTL_MS = 5 * 60 * 1000;
const RECENT_SIGN_IN_MS = 10 * 60 * 1000;
const ORGANISER_SESSION_MS = 30 * 60 * 1000;
const STEP_UP_PURPOSES = ['pii', 'passkey', 'organiser'];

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
function createIdentityService({ db, FieldValue, audit, vault, webauthn = {}, alerts = null, authAdmin = null }) {
  const deleteHooks = [];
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

  async function isAdmin(userId) {
    if (!userId) return false;
    return (await db.collection('admins').doc(userId).get()).exists;
  }

  async function privateEnvelope(userId) {
    const doc = await db.collection('identityPrivate').doc(userId).get();
    return doc.exists ? doc.data().pii : null;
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
   * For every organiser tool: an organiser, with a live organiser session
   * @throws permission-denied (details.reason 'organiser-session-required' when only the passkey check is missing)
   */
  async function requireOrganiser(context) {
    await requireAdminUser(context);
    if (!(await organiserSession(context))) {
      throw new ApiError('permission-denied', 'Confirm it\'s you with your passkey first', { reason: 'organiser-session-required' });
    }
  }

  async function passkeysOf(userId) {
    const snap = await db.collection('passkeys').where('uid', '==', userId).get();
    return snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  }

  async function saveChallenge(userId, purpose, challenge, rpID) {
    const ref = db.collection('webauthnChallenges').doc();
    await ref.set({ uid: userId, purpose, challenge, rpID, expiresAt: Date.now() + CHALLENGE_TTL_MS, used: false });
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
   * Is this a live step-up grant for this user and purpose?
   */
  async function checkGrant(grantId, userId, purpose) {
    if (typeof grantId !== 'string' || !grantId) return false;
    const doc = await db.collection('stepUpGrants').doc(grantId).get();
    if (!doc.exists) return false;
    const grant = doc.data();
    return grant.uid === userId && grant.purpose === purpose && grant.expiresAt > Date.now();
  }

  // --- Teams ---

  async function logTeamEvent(type, userId, details, context = null) {
    const player = await getPlayer(userId);
    await audit.log({ type, userId, userName: player.name || null, teamId: player.teamId || null, ...details }, context);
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
  }

  async function joinTeam(userId, team) {
    await players().doc(userId).set({ teamId: team.id, teamJoinedAt: Date.now() }, { merge: true });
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
        const pii = {
          email: token.email || null,
          emailVerified: Boolean(token.emailVerified),
          realName: token.name || null,
          provider: context.signInProvider || null,
          lastSignInAt: now,
          lastSignInIp: context.ip || null
        };
        await ref.set({ pii: await vault.seal(pii, `identityPrivate/${userId}`), updatedAt: now });
        // Every signed-in player has a public record (counted as a questor, can be invited)
        await players().doc(userId).set({ updatedAt: now }, { merge: true });
        // Real names are private, and nicknames must follow the name rules: otherwise it's cleared
        const player = await getPlayer(userId);
        let nicknameNeeded = !player.name;
        const isRealName = player.name && token.name && player.name.trim().toLowerCase() === token.name.trim().toLowerCase();
        const breaksRules = player.name && !validateNickname(player.name).valid;
        if (isRealName || breaksRules) {
          await players().doc(userId).set({ name: null }, { merge: true });
          await audit.log({ type: 'nickname_cleared', userId, from: breaksRules ? player.name : null,
            reason: breaksRules ? 'breaks the name rules' : 'was the account\'s real name' }, context);
          nicknameNeeded = true;
        }
        // Sign-in times are private now; drop the old public one
        if (player.lastSeenAt !== undefined) await players().doc(userId).set({ lastSeenAt: FieldValue.delete() }, { merge: true });
        await audit.log({ type: 'sign_in', userId, userName: nicknameNeeded ? null : player.name || null, teamId: player.teamId || null,
          provider: context.signInProvider || null, email: token.email || null }, context);
        return { nicknameNeeded };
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
        await players().doc(context.uid).set({ name: value, nameChangedAt: Date.now() }, { merge: true });
        await audit.log({ type: 'nickname_change', userId: context.uid, userName: value, from: player.name || null, to: value }, context);
        await flagName('player', context.uid, value);
        return { name: value };
      },

      'profile.delete': async ({ confirm }, context) => {
        const userId = context.uid;
        if (confirm !== 'DELETE') throw new ApiError('invalid-argument', 'Type DELETE to confirm');
        if (await isAdmin(userId)) {
          throw new ApiError('failed-precondition', 'Organisers can\'t delete their account here: ask a project owner to remove your organiser rights first', { reason: 'organiser' });
        }
        if (!context.token || !context.token.authTime || Date.now() - context.token.authTime > RECENT_SIGN_IN_MS) {
          throw new ApiError('failed-precondition', 'For your safety, sign out and in again, then delete your account within 10 minutes', { reason: 'recent-sign-in-required' });
        }
        const player = await getPlayer(userId);
        await leaveCurrentTeam(userId, player);   // a captain with teammates must hand over first
        // Each engine removes its part (routes, land, quest results, Strava link)
        for (const hook of deleteHooks) await hook(userId);
        const pending = await invites().where('toUserId', '==', userId).where('status', '==', 'pending').get();
        const sent = await invites().where('fromUserId', '==', userId).where('status', '==', 'pending').get();
        for (const doc of [...pending.docs, ...sent.docs]) await doc.ref.update({ status: 'cancelled', respondedAt: Date.now() });
        for (const doc of (await db.collection('passkeys').where('uid', '==', userId).get()).docs) await doc.ref.delete();
        await db.collection('organiserSessions').doc(userId).delete();
        await db.collection('identityPrivate').doc(userId).delete();
        await players().doc(userId).delete();
        await audit.log({ type: 'account_deleted', userId, userName: player.name || null, teamId: player.teamId || null }, context);
        if (authAdmin) await authAdmin.deleteUser(userId);
        return { deleted: true };
      },

      'organiser.status': async (payload, context) => {
        const adminDoc = await db.collection('admins').doc(context.uid).get();
        if (!adminDoc.exists) return { admin: false, hasPasskey: false, canEnrol: false, session: null };
        const session = await organiserSession(context);
        return {
          admin: true,
          hasPasskey: (await passkeysOf(context.uid)).length > 0,
          canEnrol: millis(adminDoc.data().passkeyEnrolUntil) > Date.now(),
          session: session ? { expiresAt: session.expiresAt } : null
        };
      },

      'passkey.list': async (payload, context) => {
        await requireAdminUser(context);
        const keys = await passkeysOf(context.uid);
        return { passkeys: keys.map(k => ({ id: k.id, label: k.label || 'Passkey', createdAt: k.createdAt, lastUsedAt: k.lastUsedAt || null })) };
      },

      'passkey.registerOptions': async ({ grantId }, context) => {
        await requireAdminUser(context);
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
            throw new ApiError('failed-precondition', 'Ask a project owner to open passkey enrolment for your account first', { reason: 'enrolment-closed' });
          }
          if (!context.token || !context.token.authTime || Date.now() - context.token.authTime > RECENT_SIGN_IN_MS) {
            throw new ApiError('failed-precondition', 'Sign out and in again, then add your passkey within 10 minutes', { reason: 'recent-sign-in-required' });
          }
        }
        const player = await getPlayer(context.uid);
        const options = await lib.generateRegistrationOptions({
          rpName: webauthn.rpName || 'QuestConquer',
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
          await db.collection('admins').doc(context.uid).update({ passkeyEnrolUntil: FieldValue.delete() });
        }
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
        const ref = db.collection('passkeys').doc(String(id || ''));
        const doc = await ref.get();
        if (!doc.exists || doc.data().uid !== context.uid) throw new ApiError('not-found', 'No such passkey');
        await ref.delete();
        await audit.log({ type: 'passkey_removed', userId: context.uid, passkeyId: doc.id, severity: 'high' }, context);
        return { removed: true };
      },

      'stepUp.options': async ({ purpose }, context) => {
        await requireAdminUser(context);
        if (!STEP_UP_PURPOSES.includes(purpose)) throw new ApiError('invalid-argument', 'Unknown purpose');
        const { rpID } = relyingParty(context);
        const keys = (await passkeysOf(context.uid)).filter(k => !k.rpID || k.rpID === rpID);
        if (!keys.length) throw new ApiError('failed-precondition', 'Add a passkey first (Settings → Your passkeys)', { reason: 'no-passkey' });
        const options = await lib.generateAuthenticationOptions({
          rpID,
          allowCredentials: keys.map(k => ({ id: k.id, transports: k.transports || [] })),
          userVerification: 'required'
        });
        const challengeId = await saveChallenge(context.uid, `stepUp:${purpose}`, options.challenge, rpID);
        return { challengeId, options };
      },

      'stepUp.verify': async ({ challengeId, response, purpose }, context) => {
        await requireAdminUser(context);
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
        const grant = db.collection('stepUpGrants').doc();
        const expiresAt = Date.now() + (purpose === 'organiser' ? ORGANISER_SESSION_MS : GRANT_TTL_MS);
        await grant.set({ uid: context.uid, purpose, passkeyId: key.id, createdAt: Date.now(), expiresAt });
        if (purpose === 'organiser') {
          // Tied to this sign-in: the database rules check the same sign-in time on quest and settings edits
          await db.collection('organiserSessions').doc(context.uid).set({
            expiresAt, authTime: (context.token && context.token.authTime) || null, passkeyId: key.id, grantId: grant.id, startedAt: Date.now()
          });
        }
        await audit.log({ type: 'step_up', userId: context.uid, purpose, passkeyId: key.id, grantId: grant.id }, context);
        return { grantId: grant.id, expiresAt };
      },

      'team.create': withPlayer(async (data, userId, player, log) => {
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
        await requireOrganiser(context);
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
        await requireOrganiser(context);
        const team = await loadTeam(teamId);
        const why = String(reason || '').trim().slice(0, 300) || 'dissolved by an organiser';
        await dissolve(team.id, context.uid, `organiser: ${why}`);
        await logTeamEvent('team_admin_dissolve', context.uid, { dissolvedTeamId: team.id, teamName: team.name, reason: why, severity: 'high' }, context);
        return { dissolved: true };
      },

      'team.join': withPlayer(async (data, userId, player, log) => {
        const team = await loadTeam(data.teamId);
        if (player.teamId === team.id) return { teamId: team.id };
        if (team.joinPolicy === 'invite') {
          const invited = await invites().where('toUserId', '==', userId).where('status', '==', 'pending').get();
          if (!invited.docs.some(doc => doc.data().teamId === team.id)) {
            throw new ApiError('permission-denied', `${team.name} is invite only: ask the captain to invite you`);
          }
        }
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
        const team = await loadTeam(invite.data().teamId);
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
    api, getPlayer, getPlayers, teamOf, membersOf, addTotals, isAdmin, requireOrganiser, checkGrant, privateEnvelope,
    onAccountDelete(hook) { deleteHooks.push(hook); }
  };
}

export { createIdentityService };
