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
 *
 * Other engines use the service directly (same server): getPlayer, getPlayers, teamOf, membersOf,
 * addTotals (running totals such as quest points or a team's land score, inside their transaction).
 *
 * Storage: players/{userId} (name, presence, teamId, totals), teams/{teamId}, invites/{id}, admins/{userId}.
 */

import { ApiError, defineApi } from '@questconquer/platform';
import { captainOf, validateTeamName } from './teams.js';

/**
 * @param {Object} deps - { db (Firestore admin), FieldValue, audit: { log(event) } }
 */
function createIdentityService({ db, FieldValue, audit }) {
  const players = () => db.collection('players');
  const teams = () => db.collection('teams');
  const invites = () => db.collection('invites');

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

  // --- Teams ---

  async function logTeamEvent(type, userId, details) {
    const player = await getPlayer(userId);
    await audit.log({ type, userId, userName: player.name || null, teamId: player.teamId || null, ...details });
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

  // Each team operation gets the caller's ID and current player record
  const withPlayer = handler => async (payload, context) => handler(payload, context.uid, await getPlayer(context.uid));

  const api = defineApi({
    name: 'identity',
    version: 1,
    operations: {
      'team.create': withPlayer(async (data, userId, player) => {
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
        await logTeamEvent('team_create', userId, { newTeamId: ref.id, teamName: name });
        return { teamId: ref.id };
      }),

      'team.join': withPlayer(async (data, userId, player) => {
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
        await logTeamEvent('team_change', userId, { fromTeamId, toTeamId: team.id, toTeamName: team.name });
        return { teamId: team.id };
      }),

      'team.leave': withPlayer(async (data, userId, player) => {
        if (!player.teamId) return { teamId: null };
        const fromTeamId = player.teamId;
        await leaveCurrentTeam(userId, player);
        await logTeamEvent('team_change', userId, { fromTeamId, toTeamId: null });
        return { teamId: null };
      }),

      'team.invite': withPlayer(async (data, userId, player) => {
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
        await logTeamEvent('team_invite', userId, { invitedUserId: target.id, invitedName: target.data().name || null });
        return { invited: true };
      }),

      'team.cancelInvite': withPlayer(async (data, userId) => {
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

      'team.respond': withPlayer(async (data, userId, player) => {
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
        await logTeamEvent('team_change', userId, { fromTeamId, toTeamId: team.id, toTeamName: team.name, viaInvite: true });
        return { teamId: team.id };
      }),

      'team.remove': withPlayer(async (data, userId, player) => {
        const team = await loadTeam(player.teamId);
        requireCaptain(team, userId);
        if (data.userId === userId) throw new ApiError('invalid-argument', 'Captains leave with "Leave team" (after handing over), not by removing themselves');
        const member = await players().doc(String(data.userId || '')).get();
        if (!member.exists || member.data().teamId !== team.id) throw new ApiError('not-found', 'That player is not in your team');
        await member.ref.set({ teamId: null, teamJoinedAt: null }, { merge: true });
        await logTeamEvent('team_remove_member', userId, { removedUserId: member.id, removedName: member.data().name || null });
        return { removed: true };
      }),

      'team.makeCaptain': withPlayer(async (data, userId, player) => {
        const team = await loadTeam(player.teamId);
        requireCaptain(team, userId);
        const member = await players().doc(String(data.userId || '')).get();
        if (!member.exists || member.data().teamId !== team.id) throw new ApiError('not-found', 'That player is not in your team');
        await teams().doc(team.id).update({ captainId: member.id });
        await logTeamEvent('team_captain', userId, { newCaptainId: member.id, newCaptainName: member.data().name || null });
        return { captainId: member.id };
      }),

      'team.setPolicy': withPlayer(async (data, userId, player) => {
        const team = await loadTeam(player.teamId);
        requireCaptain(team, userId);
        const joinPolicy = data.joinPolicy === 'invite' ? 'invite' : 'open';
        await teams().doc(team.id).update({ joinPolicy });
        await logTeamEvent('team_policy', userId, { joinPolicy });
        return { joinPolicy };
      }),

      'team.dissolve': withPlayer(async (data, userId, player) => {
        const team = await loadTeam(player.teamId);
        requireCaptain(team, userId);
        await dissolve(team.id, userId, 'dissolved by captain');
        return { dissolved: true };
      })
    }
  });

  return { api, getPlayer, getPlayers, teamOf, membersOf, addTotals };
}

export { createIdentityService };
