/**
 * Friends, party, blocking and channel invites. Everything is stored on the account record (accounts.json) and
 * refers to other accounts by their canonical accountId. A party is copied onto each member's record; every
 * change rewrites all copies inside one updateUsers call.
 */
import crypto from 'crypto';
import express, { Request, Response } from 'express';
import type { Account } from './accounts';
import { Tier, UserRecord, loadUsers, updateUsers } from './store';
import { treeRooms } from './servers';

export interface Party {
  partyId: string;
  leaderId: string;
  memberIds: string[];
  pendingInvites: string[];
}

export interface ChannelInvite {
  id: string;
  fromAccountId: string;
  fromCallsign: string;
  channelName: string;
  serverId?: string;
  subCategoryId?: string;
  createdAt: number;
  expiresAt: number;
}

export interface SocialData {
  friends: string[];
  blocked: string[];
  party: Party | null;
  channelInvites: ChannelInvite[];
}

const INVITE_TTL_MS = 15 * 60 * 1000;
const MAX_FRIENDS = 200;
const MAX_BLOCKED = 500;
/** Members and pending invites together. */
const MAX_PARTY = 8;
const MAX_CHANNEL_INVITES = 20;
const PARTY_TARGET = 'party';
const NOT_FOUND = 'No account with that Account ID or callsign';

class SocialError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type Users = Map<string, UserRecord>;
/** A user that has an account record, and so an accountId. */
type Member = UserRecord & { account: Account };

const hasAccount = (u: UserRecord | undefined): u is Member => Boolean(u?.account);
const members = (users: Users): Member[] => Array.from(users.values()).filter(hasAccount);
const byId = (users: Users, accountId: string) => members(users).find((u) => u.account.accountId === accountId);
const idOf = (u: Member) => u.account.accountId;
const callsignOf = (u: Member) => u.account.callsign || u.username;

const socialOf = (u: Member): SocialData =>
  (u.account.social ??= { friends: [], blocked: [], party: null, channelInvites: [] });

const without = (list: string[], id: string) => list.filter((x) => x !== id);
const hasBlocked = (a: Member, b: Member) => socialOf(a).blocked.includes(idOf(b));

function self(users: Users, username: string): Member {
  const user = users.get(username.toLowerCase());
  if (!hasAccount(user)) throw new SocialError(403, 'Sign in with your Account ID and PIN to use social features');
  return user;
}

/** By accountId or exact callsign, ignoring case. Never the caller. */
function findTarget(users: Users, me: Member, input: unknown): Member {
  const wanted = String(input ?? '').trim().toLowerCase();
  if (!wanted) throw new SocialError(400, 'An Account ID or callsign is required');
  const all = members(users);
  const target =
    all.find((u) => idOf(u).toLowerCase() === wanted) ?? all.find((u) => u.account.callsign.toLowerCase() === wanted);
  if (!target) throw new SocialError(404, NOT_FOUND);
  if (idOf(target) === idOf(me)) throw new SocialError(400, 'You cannot target your own account');
  return target;
}

/** findTarget, refused if either side has blocked the other. */
function resolveTarget(users: Users, me: Member, input: unknown): Member {
  const target = findTarget(users, me, input);
  if (hasBlocked(me, target)) throw new SocialError(409, 'Unblock that account first');
  // Answered like an unknown account, so that a block is not revealed.
  if (hasBlocked(target, me)) throw new SocialError(404, NOT_FOUND);
  return target;
}

/** Writes a party to all its members. One that has nobody left to talk to or wait for is dissolved. */
function saveParty(users: Users, party: Party) {
  const alive = party.memberIds.length > 1 || (party.memberIds.length === 1 && party.pendingInvites.length > 0);
  const leaderId = party.memberIds.includes(party.leaderId) ? party.leaderId : party.memberIds[0];
  for (const u of members(users)) {
    const social = u.account.social;
    const inParty = party.memberIds.includes(idOf(u));
    if (!inParty && social?.party?.partyId !== party.partyId) continue;
    socialOf(u).party = inParty && alive
      ? { partyId: party.partyId, leaderId, memberIds: [...party.memberIds], pendingInvites: [...party.pendingInvites] }
      : null;
  }
}

function leaveParty(users: Users, user: Member) {
  const party = socialOf(user).party;
  if (!party) return;
  socialOf(user).party = null;
  saveParty(users, { ...party, memberIds: without(party.memberIds, idOf(user)) });
}

/** Every party once, however many members hold a copy. */
function parties(users: Users): Party[] {
  const out = new Map<string, Party>();
  for (const u of members(users)) {
    const party = u.account.social?.party;
    if (party) out.set(party.partyId, party);
  }
  return Array.from(out.values());
}

const liveInvites = (invites: ChannelInvite[]) => invites.filter((i) => i.expiresAt > Date.now());

/** Takes a deleted account out of everyone's lists. Call inside the updateUsers that deletes it. */
export function forgetAccount(users: Users, gone: UserRecord) {
  if (!hasAccount(gone)) return;
  const id = idOf(gone);
  leaveParty(users, gone);
  for (const party of parties(users)) {
    if (party.pendingInvites.includes(id)) saveParty(users, { ...party, pendingInvites: without(party.pendingInvites, id) });
  }
  for (const u of members(users)) {
    const social = u.account.social;
    if (!social) continue;
    social.friends = without(social.friends, id);
    social.blocked = without(social.blocked, id);
    social.channelInvites = social.channelInvites.filter((i) => i.fromAccountId !== id);
  }
}

interface SocialDeps {
  /** The account behind the request's bearer token. */
  getUser: (authHeader: string) => UserRecord | null;
  /** Signed in and heard from recently, or in a channel (username: any case). */
  isOnline: (username: string) => boolean;
  /** Syncs with LiveKit, then gives the room's name and who is in it; undefined if there is no such room. */
  liveRoom: (key: string) => Promise<{ name: string; participants: string[] } | undefined>;
}

function stateOf(users: Users, me: Member, isOnline: SocialDeps['isOnline']) {
  const social = socialOf(me);
  const profile = (u: Member) => ({
    accountId: idOf(u),
    callsign: callsignOf(u),
    tier: u.tier as Tier,
    online: isOnline(u.username),
  });
  const known = (ids: string[]) => ids.map((id) => byId(users, id)).filter(hasAccount);
  const party = social.party;
  return {
    friends: known(social.friends).map(profile),
    party: {
      current: party
        ? {
            partyId: party.partyId,
            leaderId: party.leaderId,
            members: known(party.memberIds).map(profile),
            pendingInvites: known(party.pendingInvites).map((u) => ({ accountId: idOf(u), callsign: callsignOf(u) })),
          }
        : null,
      incomingInvites: parties(users)
        .filter((p) => p.pendingInvites.includes(idOf(me)))
        .map((p) => ({ partyId: p.partyId, leaderId: p.leaderId, members: known(p.memberIds).map(profile) })),
    },
    blocked: known(social.blocked).map((u) => ({ accountId: idOf(u), callsign: callsignOf(u) })),
    channelInvites: liveInvites(social.channelInvites),
  };
}

/** Join data comes from the server tree, so an invite can never point anywhere but at the sender's channel. */
function joinTarget(roomKey: string, serverId: unknown, subCategoryId: unknown) {
  const ref = treeRooms().get(roomKey);
  const folderPath = JSON.stringify(ref?.sub.folderPath);
  const folderId = ref?.server.folders.find((f) => JSON.stringify(f.path) === folderPath)?.id;
  const matches = (given: unknown, actual: string | undefined) => given === undefined || given === actual;
  if (!matches(serverId, ref?.server.id) || !matches(subCategoryId, folderId)) {
    throw new SocialError(400, 'serverId or subCategoryId does not belong to that channel');
  }
  return { ...(ref ? { serverId: ref.server.id } : {}), ...(folderId ? { subCategoryId: folderId } : {}) };
}

export function registerSocialRoutes(app: express.Express, deps: SocialDeps) {
  const route = (handle: (req: Request, username: string) => object | Promise<object>) =>
    async (req: Request, res: Response) => {
      const user = deps.getUser(String(req.headers.authorization ?? ''));
      if (!user) return res.status(401).json({ error: 'Session expired' });
      try {
        return res.json(await handle(req, user.username));
      } catch (err) {
        if (err instanceof SocialError) return res.status(err.status).json({ error: err.message });
        console.error('Social request failed:', err);
        return res.status(500).json({ error: 'Server error. Try again.' });
      }
    };

  /** A write that answers with the caller's new state. Throwing inside `mutate` writes nothing. */
  const change = (path: string, mutate: (users: Users, me: Member, body: Record<string, unknown>) => void) =>
    app.post(path, route((req, username) => {
      let state: object = {};
      updateUsers((users) => {
        const me = self(users, username);
        mutate(users, me, req.body ?? {});
        state = stateOf(users, me, deps.isOnline);
      });
      return state;
    }));

  app.get('/social/state', route((_req, username) => {
    const users = loadUsers();
    return stateOf(users, self(users, username), deps.isOnline);
  }));

  change('/social/friends/add', (users, me, body) => {
    const target = resolveTarget(users, me, body.target);
    const social = socialOf(me);
    if (social.friends.includes(idOf(target))) return;
    if (social.friends.length >= MAX_FRIENDS) throw new SocialError(403, `Maximum of ${MAX_FRIENDS} friends reached`);
    social.friends.push(idOf(target));
  });

  change('/social/friends/remove', (_users, me, body) => {
    const social = socialOf(me);
    social.friends = without(social.friends, String(body.targetAccountId ?? ''));
  });

  change('/social/block', (users, me, body) => {
    const target = findTarget(users, me, body.target);
    const mine = socialOf(me);
    const theirs = socialOf(target);
    const [myId, theirId] = [idOf(me), idOf(target)];
    if (!mine.blocked.includes(theirId)) {
      if (mine.blocked.length >= MAX_BLOCKED) throw new SocialError(403, `Maximum of ${MAX_BLOCKED} blocked accounts reached`);
      mine.blocked.push(theirId);
    }
    mine.friends = without(mine.friends, theirId);
    theirs.friends = without(theirs.friends, myId);
    mine.channelInvites = mine.channelInvites.filter((i) => i.fromAccountId !== theirId);
    theirs.channelInvites = theirs.channelInvites.filter((i) => i.fromAccountId !== myId);

    if (mine.party?.memberIds.includes(theirId)) leaveParty(users, target);
    // Pending party invites between the two, in either direction.
    for (const party of parties(users)) {
      const drop = party.memberIds.includes(myId) ? theirId : party.memberIds.includes(theirId) ? myId : '';
      if (party.pendingInvites.includes(drop)) {
        saveParty(users, { ...party, pendingInvites: without(party.pendingInvites, drop) });
      }
    }
  });

  change('/social/unblock', (_users, me, body) => {
    const social = socialOf(me);
    social.blocked = without(social.blocked, String(body.targetAccountId ?? ''));
  });

  change('/social/party/invite', (users, me, body) => {
    const target = resolveTarget(users, me, body.target);
    const party: Party = socialOf(me).party ??
      { partyId: `party-${crypto.randomBytes(8).toString('hex')}`, leaderId: idOf(me), memberIds: [idOf(me)], pendingInvites: [] };
    if (party.memberIds.includes(idOf(target))) throw new SocialError(409, 'Already in your party');
    if (party.pendingInvites.includes(idOf(target))) return;
    if (party.memberIds.length + party.pendingInvites.length >= MAX_PARTY) {
      throw new SocialError(403, `A party holds ${MAX_PARTY} accounts at most`);
    }
    saveParty(users, { ...party, pendingInvites: [...party.pendingInvites, idOf(target)] });
  });

  change('/social/party/accept', (users, me, body) => {
    const myId = idOf(me);
    const find = () =>
      parties(users).find((p) => p.partyId === body.partyId && p.pendingInvites.includes(myId));
    const invited = find();
    if (!invited) throw new SocialError(404, 'That party invite no longer exists');
    const blocked = invited.memberIds
      .map((id) => byId(users, id))
      .filter(hasAccount)
      .some((u) => hasBlocked(u, me) || hasBlocked(me, u));
    if (blocked) throw new SocialError(403, 'You cannot join that party');
    leaveParty(users, me);
    const party = find()!;
    saveParty(users, { ...party, memberIds: [...party.memberIds, myId], pendingInvites: without(party.pendingInvites, myId) });
  });

  change('/social/party/decline', (users, me, body) => {
    const myId = idOf(me);
    const party = parties(users).find((p) => p.partyId === body.partyId && p.pendingInvites.includes(myId));
    if (!party) throw new SocialError(404, 'That party invite no longer exists');
    saveParty(users, { ...party, pendingInvites: without(party.pendingInvites, myId) });
  });

  change('/social/party/leave', (users, me) => {
    if (!socialOf(me).party) throw new SocialError(409, 'You are not in a party');
    leaveParty(users, me);
  });

  app.post('/social/channel-invite', route(async (req, username) => {
    const wanted = String(req.body?.target ?? '').trim();
    const channel = String(req.body?.channelName ?? '').trim();
    if (!wanted || !channel) throw new SocialError(400, 'target and channelName are required');
    const key = channel.toLowerCase();
    const room = await deps.liveRoom(key);
    if (!room?.participants.some((p) => p.toLowerCase() === username.toLowerCase())) {
      throw new SocialError(403, 'Join that channel before inviting others to it');
    }
    const join = joinTarget(key, req.body?.serverId, req.body?.subCategoryId);

    let invited: string[] = [];
    updateUsers((users) => {
      const me = self(users, username);
      let targets: Member[];
      if (wanted.toLowerCase() === PARTY_TARGET) {
        const party = socialOf(me).party;
        targets = (party?.memberIds ?? [])
          .filter((id) => id !== idOf(me))
          .map((id) => byId(users, id))
          .filter(hasAccount)
          .filter((u) => !hasBlocked(u, me) && !hasBlocked(me, u));
        if (targets.length === 0) throw new SocialError(409, 'There is nobody in your party to invite');
      } else {
        targets = [resolveTarget(users, me, wanted)];
      }
      const now = Date.now();
      for (const target of targets) {
        const social = socialOf(target);
        // Inviting again to the same channel replaces the earlier invite.
        const others = liveInvites(social.channelInvites)
          .filter((i) => i.fromAccountId !== idOf(me) || i.channelName.toLowerCase() !== key);
        social.channelInvites = [...others, {
          id: `inv-${crypto.randomBytes(8).toString('hex')}`,
          fromAccountId: idOf(me),
          fromCallsign: callsignOf(me),
          channelName: room.name,
          ...join,
          createdAt: now,
          expiresAt: now + INVITE_TTL_MS,
        }].slice(-MAX_CHANNEL_INVITES);
      }
      invited = targets.map(idOf);
    });
    return { ok: true, invited };
  }));

  change('/social/channel-invite/dismiss', (_users, me, body) => {
    const social = socialOf(me);
    const live = liveInvites(social.channelInvites);
    if (!live.some((i) => i.id === body.inviteId)) throw new SocialError(404, 'That invite no longer exists');
    social.channelInvites = live.filter((i) => i.id !== body.inviteId);
  });
}
