/**
 * Identity client: what an app uses for sign-in, the player's profile, players and teams.
 *
 *   const identity = createIdentityClient({ firebase, db, auth, api });
 *
 *   identity.onSignIn(user => …, () => …)              a signed-in player (once each), or the sign-in screen
 *   identity.signIn.google() / .apple() / .email(email, password) / .createAccount(email, password) / .resetPassword(email)
 *   identity.signIn.appleAvailable                    Sign in with Apple: in the iPhone app (nativeSignIn) only
 *   identity.signOut()
 *   identity.checkIn()                                → { nicknameNeeded, previousVisitAt, zipNeeded, signingUp }  call after every sign-in: the server keeps
 *                                                       the account's email and real name, encrypted, and never as the nickname
 *   identity.setZip(zip)                              → { joined }   the player's zip code (kept encrypted); a new account
 *                                                       (signingUp) can only play once it's given one where sign-ups are open
 *   identity.areas.subscribe(cb) / .save({ areaId?, name, zips }) / .remove(areaId)   organisers: areas of zip codes
 *   identity.setNickname(name)                        → { name }   checked by the server against the name rules
 *   identity.setPublicProfile({ description, pronouns })   the public profile (checked by the server)
 *   identity.privateProfile.…                         private details, encrypted on this device with the
 *                                                       player's passphrase (private-profile-client.js)
 *   identity.deleteAccount()                          → { deleted }   deletes the player's account and signs out
 *   identity.profile.load(userId)                     the player's public record
 *   identity.privacy.zones() / .setZones(zones)       → [{ lat, lng, radiusM, label }]   the player's privacy zones
 *                                                       (land claimed inside counts but isn't shown to other players)
 *   identity.presence.update({ active, mode, startedAt })   "questing now", every minute while recording
 *   identity.presence.setVisibility(visibility)       'nobody' | 'team' | 'everyone' (who sees you're out by name)
 *   identity.subscribePresence(teamId, cb)            cb({ userId: { activeSince, activeMode, lastActiveAt } }) for
 *                                                       the players shown to this player (everyone, own team, self)
 *   identity.subscribeQuestingCount(cb)               cb(number of players out now, shown by name or not)
 *   identity.isAdmin(userId)
 *   identity.subscribePlayers(cb)  cb({ userId: player })     live
 *   identity.subscribeTeams(cb)    cb([team])                 live, sorted by name
 *   identity.subscribeInvites(cb)  cb([invite])               live
 *   identity.teams.create(name, joinPolicy) / .join(teamId) / .leave() / .invite(userId) / .cancelInvite(inviteId)
 *                 .respond(inviteId, accept) / .remove(userId) / .makeCaptain(userId) / .setPolicy(joinPolicy) / .dissolve()
 *
 *   identity.passkeys.list() / .add(label) / .remove(id)   organisers' passkeys (add and remove ask for a passkey
 *                                                       when one exists)
 *   identity.stepUp(purpose, target?)                 → grantId   asks for the organiser's passkey; purpose 'pii' or 'passkey',
 *                                                       or 'review' / 'account' for one player (target: their ID)
 *   identity.withPasskey(purpose, target, grantId => call)   runs call with a passkey grant, reusing one from the
 *                                                       last 5 minutes, and asks again once if the server says it ran out
 *   identity.players.review(playerId, reason)         → { file }   a player's whole record (organisers; passkey for that player)
 *   identity.players.suspend(playerId, reason, message) / .unsuspend(playerId, reason)   (organisers; passkey for
 *                                                       that player; message is what the player is told)
 *   identity.players.appealReply(playerId, response)  (organisers) reply to an appeal without unlocking
 *   identity.players.setVerified(playerId, reason, verified)   (organisers; passkey for that player) verify a testing account
 *   identity.signIn.sendVerification() / .refreshVerification()   the emailed link, and noticing it was used
 *   identity.device.register(platform)                → deviceId (or null without storage)   on every sign-in
 *   identity.device.sign(text)                        → signature from this device's key (or null)
 *   identity.device.list() / .rename(deviceId, name) / .retire(deviceId)   the player's devices
 *   identity.account.status()                         → { suspended, since, message, appeals, appealsLeft }
 *   identity.account.appeal(text)                     a suspended player appeals
 *   identity.watchAccount(uid, { onSuspended, onDeleted })   this player's account, live from the server (not the
 *                                                       device's copy): suspended, or deleted from another device
 *   identity.watchOrganiser(uid, onChange)            the organiser's own record: onChange() when their levels or
 *                                                       areas change or they're removed
 *   identity.organiser.status()                       → { admin, roles, hasPasskey, canEnrol, session: { expiresAt } | null }
 *   identity.organiser.list() / .set(playerId, roles, reason, areaIds?) / .remove(playerId, reason) / .openEnrolment(playerId, reason)   (super admins)
 *   identity.organiser.start()                        → { expiresAt }   asks for the passkey: organiser tools work for 30 minutes
 *
 * Each subscribe returns an unsubscribe function. Team changes go through the identity API
 * (server checks and audit log); profile fields go straight to the player's own record.
 */

import { startRegistration, startAuthentication } from '@simplewebauthn/browser';
import { captainOf, validateTeamName, displayName } from './teams.js';
import { validateNickname } from './names.js';
import { createPrivateProfileClient } from './private-profile-client.js';
import { deviceKey } from './device-key.js';
import { PRESENCE_TIMEOUT_MS } from './privacy.js';

/**
 * @param {Object} deps
 *   firebase: the Firebase compat namespace (for auth providers)
 *   db, auth: Firestore and Auth (compat)
 *   api: (op, payload) => Promise, for identity v1 (from createApiClient(...)('identity', 1))
 *   nativeSignIn: in an app, { google, apple: async () => Firebase credential } from the phone's own
 *                 sign-in screens (Google refuses sign-in inside an app's web view); null in a browser
 *   vaultPasskeys: in an app that has native passkeys for its website address, { credentials, rpId }
 *   engineStepUp: on the Identity Engine's own site, its client (apps/web/src/identity-engine.js):
 *                 organisers' passkeys are then the engine's. Each check is made at the engine and
 *                 its grant taken by the game's server (stepUp.redeem); adding one sets it up at the
 *                 engine if need be, then has it approved for organiser tools (passkey.adopt).
 *                 null elsewhere (localhost: the game's own passkeys)
 *                 (credentials shaped like navigator.credentials); null otherwise
 */
function createIdentityClient({ firebase, db, auth, api, nativeSignIn = null, vaultPasskeys = null, engineStepUp = null }) {
  const live = (query, onDocs, label) => query.onSnapshot((snapshot) => {
    const docs = [];
    snapshot.forEach(doc => docs.push({ id: doc.id, ...doc.data() }));
    onDocs(docs);
  }, error => console.error(`Failed to load ${label}:`, error));

  // Passkeys for private details: the browser's own in a browser; in an app, only native passkeys
  // tied to the game's website address (the iPhone app on the live game)
  const privateProfile = vaultPasskeys
    ? createPrivateProfileClient({ db, api, passkeys: true, credentials: vaultPasskeys.credentials, rpId: vaultPasskeys.rpId })
    : createPrivateProfileClient({ db, api, passkeys: !nativeSignIn });

  // Sign-in is always to a real account. Anonymous accounts (from before logins) are never linked,
  // so whoever signs in on a device never takes over an earlier account left on it
  const signIn = {
    appleAvailable: Boolean(nativeSignIn && nativeSignIn.apple),
    async apple() {
      if (!nativeSignIn || !nativeSignIn.apple) throw new Error('Sign in with Apple is available in the iPhone app');
      return auth.signInWithCredential(await nativeSignIn.apple());
    },
    async google() {
      if (nativeSignIn) return auth.signInWithCredential(await nativeSignIn.google());
      return auth.signInWithPopup(new firebase.auth.GoogleAuthProvider());
    },
    email: (email, password) => auth.signInWithEmailAndPassword(email, password),
    // A new email account gets its verification link straight away (a failure to send doesn't stop
    // the sign-up: the player can send it again from the banner or the Profile tab)
    async createAccount(email, password) {
      const credential = await auth.createUserWithEmailAndPassword(email, password);
      await credential.user.sendEmailVerification().catch(error => console.warn('Verification email not sent:', error));
      return credential;
    },
    resetPassword: email => auth.sendPasswordResetEmail(email),
    sendVerification: () => auth.currentUser.sendEmailVerification(),
    async refreshVerification() {
      await auth.currentUser.reload();
      await auth.currentUser.getIdToken(true);
    }
  };

  // A passkey check now: the server sends a challenge, the device signs it, the server returns a short grant
  async function stepUp(purpose, target) {
    return (await passkeyCheck(purpose, target)).grantId;
  }

  async function passkeyCheck(purpose, target) {
    if (engineStepUp) {
      const { grantId } = await engineStepUp.stepUp(purpose, target);
      return api('stepUp.redeem', { grantId, purpose, target: target || null });
    }
    const { challengeId, options } = await api('stepUp.options', { purpose, target });
    const response = await startAuthentication({ optionsJSON: options });
    return api('stepUp.verify', { challengeId, response, purpose });
  }

  // Organiser passkeys at the engine: one already approved agrees (if any); if every engine passkey
  // they have is approved already, a new one is set up there (with an engine passkey check when they
  // have one); then the passkey they confirm with now is approved for organiser tools
  async function addEnginePasskey(label) {
    const approved = (await api('passkey.list')).passkeys;
    const approvedBy = approved.length ? await stepUp('passkey') : null;
    const { passkeys: atEngine } = await engineStepUp.status();
    const approvedIds = new Set(approved.map(k => k.id));
    if (atEngine.every(k => approvedIds.has(k.id))) {
      const engineGrant = atEngine.length ? (await engineStepUp.stepUp('passkey')).grantId : null;
      await engineStepUp.enrol(label, engineGrant);
    }
    const { grantId } = await engineStepUp.stepUp('organiser');
    return api('passkey.adopt', { grantId, approvedBy });
  }

  // A passkey check is reused for its 5 minutes (per purpose and player); if the server says it has
  // run out, ask again once
  const grants = new Map();
  async function withGrant(purpose, target, call) {
    const key = `${purpose}:${target || ''}`;
    const fresh = async () => {
      const { grantId, expiresAt } = await passkeyCheck(purpose, target);
      grants.set(key, { grantId, expiresAt });
      return grantId;
    };
    const cached = grants.get(key);
    const grantId = cached && cached.expiresAt - Date.now() > 15000 ? cached.grantId : await fresh();
    try {
      return await call(grantId);
    } catch (error) {
      if (!(error.details && error.details.reason === 'step-up-required')) throw error;
      grants.delete(key);
      return call(await fresh());
    }
  }

  return {
    signIn,
    checkIn: () => api('profile.checkIn'),
    // A new account finishes signing up with it (error details.reason 'area-not-open' if sign-ups there
    // aren't open); anyone else changes theirs
    setZip: zip => api('profile.setZip', { zip }),
    // Areas (organisers): named sets of zip codes, for who can sign up and where organisers set up quests
    areas: {
      subscribe: cb => db.collection('areas').onSnapshot((snapshot) => {
        const list = [];
        snapshot.forEach(doc => list.push({ id: doc.id, ...doc.data() }));
        cb(list.sort((a, b) => String(a.name).localeCompare(String(b.name))));
      }, error => console.error('Failed to load areas:', error)),
      save: ({ areaId = null, name, zips }) => api('area.save', { areaId, name, zips }),
      remove: areaId => api('area.remove', { areaId })
    },
    setNickname: name => api('profile.setNickname', { name }),
    setPublicProfile: fields => api('profile.setPublic', fields),
    // This device's signing key (device-key.js): every activity is signed with it
    device: {
      async register(platform) {
        const key = await deviceKey().catch(() => null);
        if (!key || !auth.currentUser) return null;
        const signedAt = Date.now();
        const proof = await key.sign(`register:${auth.currentUser.uid}:${key.deviceId}:${signedAt}`);
        await api('device.register', { publicKey: key.publicJwk, platform, proof, signedAt });
        return key.deviceId;
      },
      async sign(text) {
        const key = await deviceKey().catch(() => null);
        return key ? key.sign(text) : null;
      },
      async currentId() {
        const key = await deviceKey().catch(() => null);
        return key ? key.deviceId : null;
      },
      list: async () => (await api('device.list')).devices,
      rename: (deviceId, name) => api('device.rename', { deviceId, name }),
      retire: deviceId => api('device.retire', { deviceId })
    },
    account: {
      status: () => api('account.status'),
      appeal: text => api('account.appeal', { text })
    },
    privateProfile,
    async deleteAccount() {
      const result = await api('profile.delete', { confirm: 'DELETE' });
      await auth.signOut().catch(() => {});   // the account is already gone on the server
      return result;
    },
    validateNickname,
    stepUp,
    withPasskey: withGrant,
    players: {
      review: (playerId, reason) => withGrant('review', playerId, grantId => api('player.review', { playerId, grantId, reason })),
      suspend: (playerId, reason, message) => withGrant('account', playerId, grantId => api('player.suspend', { playerId, grantId, reason, message })),
      appealReply: (playerId, response) => api('player.appealReply', { playerId, response }),
      emailStatus: () => api('player.emailStatus'),
      setVerified: (playerId, reason, verified) => withGrant('account', playerId, grantId => api('player.setVerified', { playerId, grantId, reason, verified })),
      unsuspend: (playerId, reason) => withGrant('account', playerId, grantId => api('player.unsuspend', { playerId, grantId, reason }))
    },
    organiser: {
      status: () => api('organiser.status'),
      list: async () => (await api('organiser.list')).organisers,
      set: (playerId, roles, reason, areaIds = []) => withGrant('account', playerId, grantId => api('organiser.set', { playerId, roles, areaIds, grantId, reason })),
      remove: (playerId, reason) => withGrant('account', playerId, grantId => api('organiser.remove', { playerId, grantId, reason })),
      openEnrolment: (playerId, reason) => withGrant('account', playerId, grantId => api('organiser.openEnrolment', { playerId, grantId, reason })),
      start: async () => ({ expiresAt: (await passkeyCheck('organiser')).expiresAt })
    },
    passkeys: {
      list: async () => (await api('passkey.list')).passkeys,
      async add(label) {
        if (engineStepUp) return addEnginePasskey(label);
        let grantId = null;
        const existing = (await api('passkey.list')).passkeys;
        if (existing.length) grantId = await stepUp('passkey');
        const { challengeId, options } = await api('passkey.registerOptions', { grantId });
        const response = await startRegistration({ optionsJSON: options });
        return api('passkey.register', { challengeId, response, label });
      },
      async remove(id) {
        const grantId = await stepUp('passkey');
        return api('passkey.remove', { id, grantId });
      }
    },
    // Signing out forgets the private details key remembered on this device
    async signOut() {
      if (auth.currentUser) await privateProfile.lock(auth.currentUser.uid).catch(() => {});
      return auth.signOut();
    },
    currentUser: () => auth.currentUser,

    // Calls signedIn(user) once for each signed-in player, signedOut() otherwise. An anonymous account
    // left on the device (from before logins) is signed out: it can't play, and it's never linked
    onSignIn(signedIn, signedOut) {
      let current = null;
      return auth.onAuthStateChanged((user) => {
        if (user && user.isAnonymous) {
          current = null;
          auth.signOut().catch(error => console.warn('Could not sign out an anonymous account:', error));
          signedOut();
        } else if (user) {
          if (current === user.uid) return;
          current = user.uid;
          signedIn(user);
        } else {
          current = null;
          signedOut();
        }
      });
    },

    profile: {
      async load(userId) {
        const doc = await db.collection('players').doc(userId).get();
        return doc.exists ? doc.data() : null;
      }
    },

    privacy: {
      zones: async () => (await api('privacy.zones')).zones,
      setZones: async zones => (await api('privacy.setZones', { zones })).zones
    },

    presence: {
      update: ({ active, mode = null, startedAt = null }) => api('presence.update', { active, mode, startedAt }),
      setVisibility: visibility => api('presence.setVisibility', { visibility })
    },

    // The database rules only let each query return players who chose to be shown to this player
    subscribePresence(teamId, cb) {
      const uid = auth.currentUser && auth.currentUser.uid;
      const parts = { everyone: {}, team: {}, self: {} };
      const merge = () => cb({ ...parts.everyone, ...parts.team, ...parts.self });
      const toMap = docs => Object.fromEntries(docs.map(({ id, ...data }) => [id, data]));
      const stops = [
        live(db.collection('presence').where('visibility', '==', 'everyone'), (docs) => { parts.everyone = toMap(docs); merge(); }, 'presence'),
        teamId ? live(db.collection('presence').where('visibility', '==', 'team').where('teamId', '==', teamId), (docs) => { parts.team = toMap(docs); merge(); }, 'team presence') : null,
        uid ? db.collection('presence').doc(uid).onSnapshot((doc) => { parts.self = doc.exists ? { [uid]: doc.data() } : {}; merge(); },
          error => console.error('Failed to load your presence:', error)) : null
      ].filter(Boolean);
      return () => stops.forEach(stop => stop());
    },

    subscribeQuestingCount(cb) {
      return db.collection('stats').doc('questing').onSnapshot((doc) => {
        const now = Date.now();
        const active = (doc.exists && doc.data().active) || {};
        cb(Object.values(active).filter(at => now - at < PRESENCE_TIMEOUT_MS).length);
      }, error => console.error('Failed to load who is out:', error));
    },

    // The server's word only (fromCache false): a phone that was offline acts once it's back online
    watchAccount(uid, { onSuspended, onDeleted }) {
      let seen = false;
      const stops = [
        db.collection('accountNotices').doc(uid).onSnapshot((doc) => {
          if (!doc.metadata.fromCache && doc.exists && doc.data().suspended) onSuspended(doc.data());
        }, error => console.error('Failed to watch the account:', error)),
        db.collection('players').doc(uid).onSnapshot((doc) => {
          if (doc.exists) seen = true;
          else if (seen && !doc.metadata.fromCache) onDeleted();
        }, error => console.error('Failed to watch the player record:', error))
      ];
      return () => stops.forEach(stop => stop());
    },

    watchOrganiser(uid, onChange) {
      let first = null;
      const key = doc => (doc.exists ? JSON.stringify({ roles: doc.data().roles || null, areaIds: doc.data().areaIds || [] }) : 'removed');
      return db.collection('admins').doc(uid).onSnapshot((doc) => {
        if (doc.metadata.fromCache) return;
        if (first === null) first = key(doc);
        else if (key(doc) !== first) onChange();
      }, error => console.error('Failed to watch the organiser record:', error));
    },

    async isAdmin(userId) {
      try {
        return (await db.collection('admins').doc(userId).get()).exists;
      } catch (error) {
        return false;
      }
    },

    subscribePlayers(cb) {
      return live(db.collection('players'), (docs) => {
        const players = {};
        docs.forEach(({ id, ...data }) => { players[id] = data; });
        cb(players);
      }, 'players');
    },

    subscribeTeams(cb) {
      return live(db.collection('teams'), docs => cb(docs.sort((a, b) => (a.name || '').localeCompare(b.name || ''))), 'teams');
    },

    subscribeInvites(cb) {
      return live(db.collection('invites'), cb, 'invites');
    },

    teams: {
      create: (name, joinPolicy) => api('team.create', { name, joinPolicy }),
      join: teamId => api('team.join', { teamId }),
      leave: () => api('team.leave'),
      invite: toUserId => api('team.invite', { toUserId }),
      cancelInvite: inviteId => api('team.cancelInvite', { inviteId }),
      respond: (inviteId, accept) => api('team.respond', { inviteId, accept: Boolean(accept) }),
      remove: userId => api('team.remove', { userId }),
      makeCaptain: userId => api('team.makeCaptain', { userId }),
      setPolicy: joinPolicy => api('team.setPolicy', { joinPolicy }),
      dissolve: () => api('team.dissolve'),
      // Organisers only
      adminCreate: (name, joinPolicy, captainId) => api('team.adminCreate', { name, joinPolicy, captainId: captainId || null }),
      adminDissolve: (teamId, reason) => api('team.adminDissolve', { teamId, reason }),
      adminSetPaid: (teamId, paid, reason) => api('team.adminSetPaid', { teamId, paid: Boolean(paid), reason })
    },

    captainOf,
    validateTeamName,
    displayName
  };
}

export { createIdentityClient };
