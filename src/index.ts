import { registerAdminRoutes } from './admin';
import { registerAuthRoutes } from './auth';
import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import {
  FREE_WAN_SEC,
  UserRecord,
  RESERVED_MESSAGE,
  addWanUsage,
  isReservedName,
  loadPermanentChannels,
  loadUsers,
  todayUTC,
  updateChannels,
  planOf,
  updateUsers,
  wanUsedToday,
} from './store';
import { allowedDevices, leaseKeyPath, leasePublicKey, participantId, usernameOf } from './accounts';
import { heartbeatLease } from './auth';
import { revocationList } from './escrow';
import { registerUpgradeRoutes } from './upgrade';
import { registerSocialRoutes } from './social';
import {
  TreeError,
  VoiceServer,
  addFolder,
  addSubChannel,
  browseView,
  createServer,
  emptyRetentionHours,
  listServers,
  lookupServer,
  ownedServerNames,
  ownedView,
  publicView,
  purgeExpired,
  touchRooms,
  treeRooms,
} from './servers';

const app = express();
// Behind Caddy: without this every client shares one address and one registration allowance.
app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);
app.use(cors());
// The raw bytes are kept for webhook signatures.
app.use(express.json({ verify: (req, _res, buf) => { (req as { rawBody?: Buffer }).rawBody = buf; } }));

const LIVEKIT_URL = 'http://127.0.0.1:7880';
const API_KEY = 'devkey';
const API_SECRET = 'secret';
const roomService = new RoomServiceClient(LIVEKIT_URL, API_KEY, API_SECRET);

const MAX_FREE_PER_CHANNEL = 4;
const PROXY_PREFIX = 'proxy-';
const SEAT_HOLD_MS = 15000;
const REGISTER_LIMIT = 5;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const PIN_LIMIT = 5;
const PIN_WINDOW_MS = 5 * 60 * 1000;
/** A running app polls /rooms far more often than this. */
const ONLINE_MS = 60_000;
const PIN_LOCKED = 'Too many wrong PIN attempts. Try again in 5 minutes.';

interface CachedRoom {
  name: string;
  numParticipants: number;
  participants: string[];
  freeParticipants: string[];
  hasPin: boolean;
  permanent: boolean;
  createdAt: number;
}

const activeSessions = new Map<string, string>();
/** Device behind a session opened through /auth. */
const sessionDevices = new Map<string, string>();
const channelPins = new Map<string, string>();
/** Last authenticated request per user (key: lower-case username). */
const lastSeen = new Map<string, number>();
const roomCache = new Map<string, CachedRoom>();
/** Free users currently in LiveKit; `pending` is presence time not yet written to users.txt. */
const wanLive = new Map<string, { last: number; pending: number }>();
/** Free seats promised by /token whose holder has not shown up in LiveKit yet: user -> seat. */
const heldSeats = new Map<string, { channel: string; at: number }>();
const registrations = new Map<string, number[]>();
/** Wrong PINs of the last 5 minutes, per address and per account. */
const pinFailures = new Map<string, { at: number; target: string }[]>();

const activeCount = (key: string) => roomCache.get(key)?.numParticipants ?? 0;

/** PIN of a room: the server tree's, else the one of a channel made through /token. */
function pinFor(key: string): string | undefined {
  const ref = treeRooms().get(key);
  return ref ? ref.server.pin : channelPins.get(key);
}

/** Every room name in use, for refusing a new one that would collide. */
function takenNames(): string[] {
  return [
    ...Array.from(treeRooms().values(), (r) => r.key),
    ...Array.from(roomCache.values(), (r) => r.name),
  ];
}

/** A live room, or a channel of the tree that is empty right now. */
function findRoom(key: string): { name: string; permanent: boolean } | undefined {
  const ref = treeRooms().get(key);
  if (ref) return { name: ref.key, permanent: true };
  return roomCache.get(key);
}

function sessionUser(token: string): UserRecord | null {
  const name = activeSessions.get(token);
  if (!name) return null;
  const user = loadUsers().get(name.toLowerCase());
  if (!user) activeSessions.delete(token);
  // A device dropped by a newer sign-in keeps its token only so that /rooms can tell it why.
  if (!user || isKicked(user, token)) return null;
  lastSeen.set(name.toLowerCase(), Date.now());
  return user;
}

function isKicked(user: UserRecord, token: string) {
  const device = sessionDevices.get(token);
  if (!device || !user.account) return false;
  return !allowedDevices(user.account, planOf(user)).some((d) => d.deviceId === device);
}

const bearer = (authHeader: string) => (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '');

function getAuthenticatedUser(authHeader: string): UserRecord | null {
  return sessionUser(bearer(authHeader));
}

/** null = unlimited (pro). */
function wanRemaining(user: UserRecord): number | null {
  if (user.tier === 'pro') return null;
  const pending = wanLive.get(user.username.toLowerCase())?.pending ?? 0;
  return Math.max(0, Math.round(FREE_WAN_SEC - wanUsedToday(user) - pending));
}

function openSession(user: UserRecord, deviceId?: string) {
  const authToken = crypto.randomBytes(24).toString('hex');
  activeSessions.set(authToken, user.username);
  if (deviceId) sessionDevices.set(authToken, deviceId);
  return { authToken, username: user.username, tier: user.tier, wanRemainingSec: wanRemaining(user) };
}

function recordWan(username: string, seconds: number) {
  if (seconds <= 0) return;
  try {
    addWanUsage(username, seconds);
  } catch (err) {
    console.error('Failed to record WAN usage:', err);
  }
}

function trackWanPresence(present: Set<string>, complete: boolean) {
  const now = Date.now();
  for (const name of present) {
    const live = wanLive.get(name);
    if (!live) {
      wanLive.set(name, { last: now, pending: 0 });
      continue;
    }
    live.pending += (now - live.last) / 1000;
    live.last = now;
    if (live.pending >= 10) {
      const whole = Math.floor(live.pending);
      live.pending -= whole;
      recordWan(name, whole);
    }
  }
  if (!complete) return; // a failed participant query is not a disconnect
  for (const [name, live] of wanLive) {
    if (present.has(name)) continue;
    wanLive.delete(name);
    recordWan(name, Math.round(live.pending));
  }
}

async function syncRoomsFromLiveKit() {
  const permChannels = loadPermanentChannels();
  const users = loadUsers();
  const liveKeys = new Set<string>();
  let listed = false;

  for (const [token, user] of activeSessions.entries()) {
    if (!users.has(user.toLowerCase())) activeSessions.delete(token);
  }

  for (const [key, perm] of permChannels.entries()) {
    if (perm.pin) channelPins.set(key, perm.pin);
    else channelPins.delete(key);
  }

  const mayStay = (identity: string, roomKey: string): boolean => {
    // A blind proxy stands in for an offline pro user and is never charged or counted.
    if (identity.startsWith(PROXY_PREFIX)) return users.get(usernameOf(identity.slice(PROXY_PREFIX.length)))?.tier === 'pro';
    const user = users.get(usernameOf(identity));
    if (!user) return false;
    // At 0 free accounts stay on the BLE mesh.
    return user.tier === 'pro' || (wanRemaining(user) ?? 1) > 0;
  };

  try {
    const tree = treeRooms();
    const occupied: string[] = [];
    const lkRooms = await roomService.listRooms();
    listed = true;
    const presentFree = new Set<string>();
    let complete = true;
    for (const r of lkRooms) {
      const key = r.name.toLowerCase();
      // Older apps still hold tokens for Alpha and Bravo: those are local channels now.
      if (isReservedName(key)) {
        await roomService.deleteRoom(r.name).catch(() => {});
        continue;
      }
      liveKeys.add(key);
      const names: string[] = [];
      const freeNames: string[] = [];
      const addName = (name: string) => {
        if (!names.some((n) => n.toLowerCase() === name.toLowerCase())) names.push(name);
      };
      try {
        const parts = await roomService.listParticipants(r.name);
        for (const p of parts) {
          const id = p.identity || p.name || '';
          if (!id) continue;
          const lower = id.toLowerCase();
          if (!mayStay(lower, key)) {
            await roomService.removeParticipant(r.name, id).catch(() => {});
          } else if (lower.startsWith(PROXY_PREFIX)) {
            addName(usernameOf(id.slice(PROXY_PREFIX.length)));
          } else {
            // Rosters list people: two devices of one account are one name.
            const name = usernameOf(id);
            const nameKey = name.toLowerCase();
            addName(name);
            if (users.get(nameKey)?.tier === 'free' && !freeNames.some((n) => n.toLowerCase() === nameKey)) {
              freeNames.push(name);
              presentFree.add(nameKey);
            }
          }
        }
      } catch {
        complete = false;
      }
      const perm = permChannels.get(key);
      const ref = tree.get(key);
      if (names.length > 0) occupied.push(key);
      roomCache.set(key, {
        name: ref?.key ?? perm?.name ?? r.name,
        numParticipants: names.length,
        participants: names,
        freeParticipants: freeNames,
        hasPin: ref ? Boolean(ref.server.pin) : channelPins.has(key),
        permanent: Boolean(perm),
        createdAt: roomCache.get(key)?.createdAt ?? Date.now(),
      });
    }
    trackWanPresence(presentFree, complete);
    touchRooms(occupied);
    // A failed participant query would make a busy channel look empty.
    if (complete) purgeExpired(activeCount);
  } catch (err) {
    // LiveKit being down is routine; a failed write of servers.json is not.
    if ((err as NodeJS.ErrnoException).path) console.error('Failed to update servers.json:', err);
  }

  for (const [key, perm] of permChannels.entries()) {
    if (!liveKeys.has(key)) {
      roomCache.set(key, {
        name: perm.name,
        numParticipants: 0,
        participants: [],
        freeParticipants: [],
        hasPin: Boolean(perm.pin),
        permanent: true,
        createdAt: roomCache.get(key)?.createdAt ?? Date.now(),
      });
    }
  }

  const now = Date.now();
  for (const [key, cached] of roomCache.entries()) {
    // A room LiveKit has closed holds nobody, however recently it was first seen.
    if (listed && !liveKeys.has(key) && cached.numParticipants > 0) {
      roomCache.set(key, { ...cached, numParticipants: 0, participants: [], freeParticipants: [] });
    }
    if (!permChannels.has(key) && !liveKeys.has(key) && now - cached.createdAt > 15000) {
      roomCache.delete(key);
      channelPins.delete(key);
    }
  }
}

setInterval(syncRoomsFromLiveKit, 2500);

/** Null when this address has used up its sign-ups; otherwise a callback that counts a successful one. */
function registrationSlot(ip: string): (() => void) | null {
  const now = Date.now();
  for (const [addr, times] of registrations) {
    const fresh = times.filter((t) => now - t < REGISTER_WINDOW_MS);
    if (fresh.length > 0) registrations.set(addr, fresh);
    else registrations.delete(addr);
  }
  const recent = registrations.get(ip) ?? [];
  if (recent.length >= REGISTER_LIMIT) return null;
  return () => { registrations.set(ip, [...(registrations.get(ip) ?? []), now]); };
}

/**
 * Counts PIN guesses against both the address and the account. A valid PIN clears only the failures of its own
 * server: otherwise joining a server of one's own would reset the count between guesses at another.
 * A missing PIN is no guess and is not counted.
 */
function checkPin(req: express.Request, user: string, target: string, required: string, pin: string): 'ok' | 'wrong' | 'locked' {
  const now = Date.now();
  for (const [who, list] of pinFailures) {
    const fresh = list.filter((f) => now - f.at < PIN_WINDOW_MS);
    if (fresh.length > 0) pinFailures.set(who, fresh);
    else pinFailures.delete(who);
  }
  const keys = [`ip:${req.ip ?? 'unknown'}`, `user:${user.toLowerCase()}`];
  if (!pin) return 'wrong';
  if (keys.some((k) => (pinFailures.get(k)?.length ?? 0) >= PIN_LIMIT)) return 'locked';
  const ok = pin === required;
  for (const k of keys) {
    const list = pinFailures.get(k) ?? [];
    pinFailures.set(k, ok ? list.filter((f) => f.target !== target) : [...list, { at: now, target }]);
  }
  return ok ? 'ok' : 'wrong';
}

/** The server a room's PIN belongs to, so that all its sub-channels count as one. */
const pinTarget = (key: string) => treeRooms().get(key)?.server.id ?? key;

/** True if `username` got (or already has) one of the free seats in `key`. */
function takeFreeSeat(username: string, key: string): boolean {
  const self = username.toLowerCase();
  const now = Date.now();
  const taken = new Set((roomCache.get(key)?.freeParticipants ?? []).map((n) => n.toLowerCase()));
  for (const [user, seat] of heldSeats) {
    if (now - seat.at > SEAT_HOLD_MS) heldSeats.delete(user);
    else if (seat.channel === key) taken.add(user);
  }
  taken.delete(self);
  if (taken.size >= MAX_FREE_PER_CHANNEL) return false;
  heldSeats.set(self, { channel: key, at: now });
  return true;
}

app.post('/login', (req, res) => {
  const username = String(req.body?.username ?? '').trim();
  const password = String(req.body?.password ?? '');
  if (!username || !password) return res.status(400).json({ error: 'Username and password are required' });

  const user = loadUsers().get(username.toLowerCase());
  if (!user || user.password !== password) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  // This endpoint knows no devices, so it would sidestep the device limit.
  if (user.account?.boundDevices.length) {
    return res.status(401).json({ error: 'Update ProxChat to sign in to this account' });
  }
  if (user.tier === 'free' && user.wanResetDate !== todayUTC()) {
    try {
      addWanUsage(user.username, 0); // persists the daily reset
    } catch (err) {
      console.error('Failed to reset daily WAN usage:', err);
    }
  }
  return res.json(openSession(user));
});

app.post('/register', (req, res) => {
  const username = String(req.body?.username ?? '').trim();
  const password = String(req.body?.password ?? '');
  if (!/^[a-zA-Z0-9_-]{3,20}$/.test(username)) {
    return res.status(400).json({ error: 'Username must be 3-20 letters, digits, _ or -' });
  }
  // These identities belong to WAN proxies and login-free relays.
  if (/^(proxy|relay|px)-/i.test(username)) return res.status(400).json({ error: 'That username is reserved' });
  // users.txt holds one account per line: a line break in a password could inject another account.
  if (password.length < 4 || password.length > 64 || password !== password.trim() || /[\x00-\x1f\x7f]/.test(password)) {
    return res.status(400).json({ error: 'Password must be 4-64 characters without leading or trailing spaces' });
  }

  const slot = registrationSlot(req.ip ?? 'unknown');
  if (!slot) return res.status(429).json({ error: 'Too many sign-ups from this network. Try again in an hour.' });

  const user: UserRecord = { username, password, tier: 'free', wanUsedSec: 0, wanResetDate: todayUTC() };
  let taken = false;
  try {
    updateUsers((users) => {
      taken = users.has(username.toLowerCase());
      if (!taken) users.set(username.toLowerCase(), user);
    });
  } catch (err) {
    console.error('Registration failed:', err);
    return res.status(500).json({ error: 'Could not create the account. Try again.' });
  }
  if (taken) return res.status(409).json({ error: 'That username is already taken' });
  slot();
  return res.json(openSession(user));
});

/**
 * Free clients report the WAN audio they receive through a nearby pro gateway over BLE. Time they spend in
 * LiveKit themselves is measured by trackWanPresence and must not be reported here. `seconds: 0` only reads.
 */
app.post('/usage', (req, res) => {
  const user = getAuthenticatedUser(String(req.headers.authorization ?? ''));
  if (!user) return res.status(401).json({ error: 'Session expired' });
  const seconds = Number(req.body?.seconds);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return res.status(400).json({ error: 'seconds must be a non-negative number' });
  }
  try {
    if (user.tier === 'free' && seconds > 0) addWanUsage(user.username, Math.min(Math.round(seconds), FREE_WAN_SEC));
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
  const current = loadUsers().get(user.username.toLowerCase()) ?? user;
  return res.json({ tier: current.tier, wanUsedSec: wanUsedToday(current), wanRemainingSec: wanRemaining(current) });
});

app.post('/token', async (req, res) => {
  const user = getAuthenticatedUser(String(req.headers.authorization ?? ''));
  if (!user) return res.status(401).json({ error: 'Account removed or session expired. Please log in again.' });

  const roomName = String(req.body?.roomName ?? '').trim();
  const pin = String(req.body?.pin ?? '').trim();
  if (!roomName) return res.status(400).json({ error: 'Room name is required' });

  const key = roomName.toLowerCase();
  const isFree = user.tier === 'free';
  // This endpoint only joins. Apps from before the server browser still ask it to create.
  if (isReservedName(roomName)) return res.status(403).json({ error: RESERVED_MESSAGE });
  if (req.body?.mode === 'create') {
    return res.status(403).json({ error: 'Create servers and sub-channels in the Servers browser. Update ProxChat.' });
  }
  // Free accounts may join any existing channel (with its PIN) on their daily minutes. The app offers only
  // those it detects over BLE; the server cannot check that.

  try {
    await syncRoomsFromLiveKit();
    const existing = findRoom(key);
    const canonicalName = existing ? existing.name : roomName;

    if (!existing) return res.status(404).json({ error: `Channel "${roomName}" does not exist.` });
    const requiredPin = pinFor(key);
    if (requiredPin !== undefined) {
      const verdict = checkPin(req, user.username, pinTarget(key), requiredPin, pin);
      if (verdict === 'locked') return res.status(429).json({ error: PIN_LOCKED });
      if (verdict === 'wrong') return res.status(403).json({ error: `PIN required or incorrect for channel "${canonicalName}".` });
    }
    if (isFree) {
      const current = loadUsers().get(user.username.toLowerCase()) ?? user;
      if ((wanRemaining(current) ?? 1) <= 0) {
        return res.status(403).json({ error: 'Your 30 free WAN minutes for today are used up. The BLE mesh still works.' });
      }
      if (!takeFreeSeat(user.username, key)) {
        return res.status(403).json({ error: `${canonicalName} already has ${MAX_FREE_PER_CHANNEL} Free devices.` });
      }
    }
    if (existing.permanent) {
      await roomService.createRoom({ name: canonicalName, emptyTimeout: 300 }).catch(() => {});
    }
    touchRooms([key]);

    // Free tokens are short-lived so a kept one cannot sidestep the seat and quota checks above.
    const identity = participantId(user.username, sessionDevices.get(bearer(String(req.headers.authorization ?? ''))));
    const at = new AccessToken(API_KEY, API_SECRET, { identity, name: user.username, ...(isFree ? { ttl: '2m' } : {}) });
    at.addGrant({ roomJoin: true, room: canonicalName, canPublish: true, canSubscribe: true });
    return res.json({ token: await at.toJwt(), hasPin: Boolean(pinFor(key)) });
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

/**
 * Option A: a device with WAN carries the channel of a pro user who has none. Only the pro user's session is
 * checked; the carrier stays anonymous and its own quota is untouched. Voice travels as data packets, so the
 * grant allows no tracks to be published.
 */
app.post('/proxy-token', async (req, res) => {
  const t2 = sessionUser(String(req.body?.t2AuthToken ?? ''));
  if (!t2) return res.status(401).json({ error: 'Pro session expired' });
  if (t2.tier !== 'pro') return res.status(403).json({ error: 'WAN proxy needs a Pro account' });

  const roomName = String(req.body?.roomName ?? '').trim();
  const pin = String(req.body?.pin ?? '').trim();
  if (!roomName) return res.status(400).json({ error: 'Room name is required' });
  if (isReservedName(roomName)) return res.status(403).json({ error: RESERVED_MESSAGE });
  const key = roomName.toLowerCase();

  try {
    await syncRoomsFromLiveKit();
    const existing = findRoom(key);
    if (!existing) return res.status(404).json({ error: `Channel "${roomName}" does not exist.` });
    const requiredPin = pinFor(key);
    if (requiredPin !== undefined) {
      const verdict = checkPin(req, t2.username, pinTarget(key), requiredPin, pin);
      if (verdict === 'locked') return res.status(429).json({ error: PIN_LOCKED });
      if (verdict === 'wrong') return res.status(403).json({ error: `PIN required or incorrect for channel "${existing.name}".` });
    }
    if (existing.permanent) {
      await roomService.createRoom({ name: existing.name, emptyTimeout: 300 }).catch(() => {});
    }
    // `username` in the reply is the owner's device identity: the carrier matches it against the BLE sender.
    const owner = participantId(t2.username, sessionDevices.get(String(req.body?.t2AuthToken ?? '')));
    const identity = `${PROXY_PREFIX}${owner}`;
    const at = new AccessToken(API_KEY, API_SECRET, { identity, name: t2.username, ttl: '2m' });
    at.addGrant({ roomJoin: true, room: existing.name, canPublish: false, canPublishData: true, canSubscribe: true });
    return res.json({ token: await at.toJwt(), identity, username: owner, roomName: existing.name });
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/mute-track', async (req, res) => {
  const user = getAuthenticatedUser(String(req.headers.authorization ?? ''));
  if (!user) return res.status(401).json({ error: 'Session expired' });

  const roomName = String(req.body?.roomName ?? '').trim();
  const trackSid = String(req.body?.trackSid ?? '').trim();
  const muted = Boolean(req.body?.muted);
  if (!roomName || !trackSid) return res.status(400).json({ error: 'roomName and trackSid are required' });

  try {
    const identity = participantId(user.username, sessionDevices.get(bearer(String(req.headers.authorization ?? ''))));
    await roomService.mutePublishedTrack(roomName, identity, trackSid, muted);
    return res.json({ ok: true, muted });
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

/** With a session token the reply also carries that account's tier, so an /admin change reaches the app at its next poll. */
app.get('/rooms', async (req, res) => {
  await syncRoomsFromLiveKit();
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  const token = bearer(String(req.headers.authorization ?? ''));
  const user = sessionUser(token);
  const name = activeSessions.get(token);
  const owner = name ? loadUsers().get(name.toLowerCase()) : undefined;
  const kicked = owner ? isKicked(owner, token) : false;
  const device = sessionDevices.get(token);
  const lease = user && device ? heartbeatLease(user, device) : null;
  let revocations: ReturnType<typeof revocationList> | undefined;
  try {
    revocations = revocationList();
  } catch (err) {
    console.error('Failed to read revocations.json:', err);
  }
  // Unlisted channels are named only to their owner and the people inside them.
  const tree = treeRooms();
  const self = user?.username.toLowerCase();
  const all = new Map(roomCache);
  // Listed user servers are named here from the moment they are made, before anybody has joined them.
  for (const server of browseView(activeCount)) {
    if (server.isLandingHub || server.permanent) continue;
    for (const { roomKey } of server.subChannels) {
      const key = roomKey.toLowerCase();
      if (all.has(key)) continue;
      all.set(key, { name: roomKey, numParticipants: 0, participants: [], freeParticipants: [], hasPin: server.hasPin, permanent: false, createdAt: 0 });
    }
  }
  const visible = Array.from(all.entries()).filter(([key, room]) => {
    const server = tree.get(key)?.server;
    if (server?.visibility !== 'unlisted') return true;
    if (user?.tier === 'pro' && server.createdBy.toLowerCase() === self) return true;
    return room.participants.some((p) => p.toLowerCase() === self);
  });
  res.json({
    revocations,
    ...(user?.tier === 'pro' ? {
      servers: browseView(activeCount),
      ownedServers: ownedServerNames(user.username),
      myServers: ownedView(user.username, activeCount),
      emptyRetentionHours: emptyRetentionHours(),
    } : {}),
    ...(user ? { tier: user.tier, wanRemainingSec: wanRemaining(user) } : {}),
    ...(lease ? { lease } : {}),
    ...(kicked ? { loggedOut: 'device_limit' } : {}),
    rooms: visible.map(([, { name, numParticipants, participants, freeParticipants, hasPin, permanent }]) => ({
      name,
      numParticipants,
      participants,
      freeCount: freeParticipants.length,
      hasPin,
      permanent,
    })),
  });
});

/** The server tree is a T2 PRO / T3 LIFETIME feature. */
function treeRoute(handle: (req: express.Request, user: UserRecord) => object) {
  return async (req: express.Request, res: express.Response) => {
    const user = getAuthenticatedUser(String(req.headers.authorization ?? ''));
    if (!user) return res.status(401).json({ error: 'Session expired' });
    if (user.tier !== 'pro') return res.status(403).json({ error: 'The server browser needs ProxChat Pro.' });
    try {
      await syncRoomsFromLiveKit();
      return res.json(handle(req, user));
    } catch (err) {
      if (err instanceof TreeError) return res.status(err.status).json({ error: err.message });
      console.error('Server tree request failed:', err);
      return res.status(500).json({ error: 'Server error. Try again.' });
    }
  };
}

const serverReply = (server: VoiceServer) => ({ server: publicView(server, server.subChannels, activeCount) });

app.get('/servers/lookup', treeRoute((req) => {
  const found = lookupServer(String(req.query.q ?? ''));
  if (!found) throw new TreeError(404, 'No server of exactly that name');
  return serverReply(found);
}));

app.post('/servers', treeRoute((req, user) => serverReply(createServer(req.body ?? {}, user.username, takenNames()))));

/** A route that adds something inside a server, guarded by that server's PIN. */
const insideServer = (add: (serverId: string, body: Record<string, unknown>, pin: string, user: string) => VoiceServer) => treeRoute((req, user) => {
  const serverId = String(req.params.serverId);
  const pin = String(req.body?.pin ?? '').trim();
  const required = listServers().find((s) => s.id === serverId)?.pin;
  // The tree refuses a wrong PIN itself; here it is only counted and locked out.
  if (required && checkPin(req, user.username, serverId, required, pin) === 'locked') throw new TreeError(429, PIN_LOCKED);
  return serverReply(add(serverId, req.body ?? {}, pin, user.username));
});

app.post('/servers/:serverId/folders', insideServer((id, body, pin, user) =>
  addFolder(id, body.name, body.parentPath, pin, user)));

app.post('/servers/:serverId/subchannels', insideServer((id, body, pin, user) =>
  addSubChannel(id, body.name, body.folderPath, pin, user, takenNames())));

try {
  updateChannels(() => {}); // drops the Alpha and Bravo lines of older servers
} catch (err) {
  console.error('Failed to update channels.txt:', err);
}

// Creates lease.ed25519.pem now rather than at the first sign-in. The key is read once: restart after replacing it.
console.log(`Lease public key ${leasePublicKey()} (from ${leaseKeyPath})`);
registerAuthRoutes(app, { openSession, registrationSlot });
registerUpgradeRoutes(app);
registerSocialRoutes(app, {
  getUser: getAuthenticatedUser,
  isOnline: (username) => {
    const key = username.toLowerCase();
    if (Date.now() - (lastSeen.get(key) ?? 0) < ONLINE_MS) return true;
    return Array.from(roomCache.values()).some((r) => r.participants.some((p) => p.toLowerCase() === key));
  },
  liveRoom: async (key) => {
    await syncRoomsFromLiveKit();
    return roomCache.get(key);
  },
});

registerAdminRoutes(app, {
  roomService,
  activeSessions,
  channelPins,
  activeCount,
  takenNames,
  getRoomsSnapshot: async () => {
    await syncRoomsFromLiveKit();
    return Array.from(roomCache.values());
  },
  wanPendingSec: (user) => wanLive.get(user)?.pending ?? 0,
  clearWanPending: (user) => {
    const live = wanLive.get(user);
    if (live) {
      live.pending = 0;
      live.last = Date.now();
    }
  },
});
app.listen(3001, '0.0.0.0', () => console.log('Token server running on 0.0.0.0:3001'));
