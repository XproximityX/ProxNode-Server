import { registerAdminRoutes } from './admin';
import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';

const app = express();
app.use(cors());
app.use(express.json());

const LIVEKIT_URL = 'http://127.0.0.1:7880';
const API_KEY = 'devkey';
const API_SECRET = 'secret';
const roomService = new RoomServiceClient(LIVEKIT_URL, API_KEY, API_SECRET);

const WHITELIST_PATH = path.resolve(__dirname, '..', 'users.txt');
const CHANNELS_PATH = path.resolve(__dirname, '..', 'channels.txt');

function loadWhitelistUsers(): Record<string, string> {
  const users: Record<string, string> = {};
  try {
    if (!fs.existsSync(WHITELIST_PATH)) return users;
    const raw = fs.readFileSync(WHITELIST_PATH, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const sep = trimmed.indexOf(':');
      if (sep <= 0) continue;
      const user = trimmed.slice(0, sep).trim();
      const pass = trimmed.slice(sep + 1).trim();
      if (user && pass) users[user] = pass;
    }
  } catch (err) {
    console.error('Failed to read users.txt:', err);
  }
  return users;
}

function isUserAllowed(username: string): boolean {
  const users = loadWhitelistUsers();
  return Object.keys(users).some((u) => u.toLowerCase() === username.toLowerCase());
}

function loadPermanentChannels(): Map<string, { name: string; pin: string }> {
  const map = new Map<string, { name: string; pin: string }>();
  try {
    if (!fs.existsSync(CHANNELS_PATH)) return map;
    const raw = fs.readFileSync(CHANNELS_PATH, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const sep = trimmed.indexOf(':');
      if (sep > 0) {
        const name = trimmed.slice(0, sep).trim();
        const pin = trimmed.slice(sep + 1).trim();
        if (name) map.set(name.toLowerCase(), { name, pin });
      } else {
        map.set(trimmed.toLowerCase(), { name: trimmed, pin: '' });
      }
    }
  } catch (err) {
    console.error('Failed to read channels.txt:', err);
  }
  return map;
}

interface CachedRoom {
  name: string;
  numParticipants: number;
  participants: string[];
  hasPin: boolean;
  permanent: boolean;
  createdAt: number;
}

const activeSessions = new Map<string, string>();
const channelPins = new Map<string, string>();
const roomCache = new Map<string, CachedRoom>();

function getAuthenticatedUser(authHeader: string): string | null {
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  const user = activeSessions.get(bearer);
  if (!user) return null;
  if (!isUserAllowed(user)) {
    activeSessions.delete(bearer);
    return null;
  }
  return user;
}

async function syncRoomsFromLiveKit() {
  const permChannels = loadPermanentChannels();
  const validUsers = loadWhitelistUsers();
  const validSet = new Set(Object.keys(validUsers).map((u) => u.toLowerCase()));
  const liveKeys = new Set<string>();

  for (const [token, user] of activeSessions.entries()) {
    if (!validSet.has(user.toLowerCase())) activeSessions.delete(token);
  }

  for (const [key, perm] of permChannels.entries()) {
    if (perm.pin) channelPins.set(key, perm.pin);
    else channelPins.delete(key);
  }

  try {
    const lkRooms = await roomService.listRooms();
    for (const r of lkRooms) {
      const key = r.name.toLowerCase();
      liveKeys.add(key);
      let names: string[] = [];
      try {
        const parts = await roomService.listParticipants(r.name);
        for (const p of parts) {
          const id = p.identity || p.name || '';
          if (id && !validSet.has(id.toLowerCase())) {
            await roomService.removeParticipant(r.name, id).catch(() => {});
          } else if (id) {
            names.push(id);
          }
        }
      } catch {}
      const perm = permChannels.get(key);
      roomCache.set(key, {
        name: perm ? perm.name : r.name,
        numParticipants: names.length,
        participants: names,
        hasPin: channelPins.has(key),
        permanent: Boolean(perm),
        createdAt: roomCache.get(key)?.createdAt ?? Date.now(),
      });
    }
  } catch {}

  for (const [key, perm] of permChannels.entries()) {
    if (!liveKeys.has(key)) {
      roomCache.set(key, {
        name: perm.name,
        numParticipants: 0,
        participants: [],
        hasPin: Boolean(perm.pin),
        permanent: true,
        createdAt: roomCache.get(key)?.createdAt ?? Date.now(),
      });
    }
  }

  const now = Date.now();
  for (const [key, cached] of roomCache.entries()) {
    if (!permChannels.has(key) && !liveKeys.has(key) && now - cached.createdAt > 15000) {
      roomCache.delete(key);
      channelPins.delete(key);
    }
  }
}

setInterval(syncRoomsFromLiveKit, 2500);

app.post('/login', (req, res) => {
  const username = String(req.body?.username ?? '').trim();
  const password = String(req.body?.password ?? '');
  if (!username || !password) return res.status(400).json({ error: 'Username and password are required' });

  const users = loadWhitelistUsers();
  const matchedKey = Object.keys(users).find((u) => u.toLowerCase() === username.toLowerCase());
  if (!matchedKey || users[matchedKey] !== password) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }

  const authToken = crypto.randomBytes(24).toString('hex');
  activeSessions.set(authToken, matchedKey);
  return res.json({ authToken, username: matchedKey });
});

app.post('/token', async (req, res) => {
  const authenticatedUser = getAuthenticatedUser(String(req.headers.authorization ?? ''));
  if (!authenticatedUser) return res.status(401).json({ error: 'Account removed or session expired. Please log in again.' });

  const roomName = String(req.body?.roomName ?? '').trim();
  const pin = String(req.body?.pin ?? '').trim();
  const mode = req.body?.mode === 'create' ? 'create' : 'join';
  if (!roomName) return res.status(400).json({ error: 'Room name is required' });

  const key = roomName.toLowerCase();

  try {
    await syncRoomsFromLiveKit();
    const existing = roomCache.get(key);
    const canonicalName = existing ? existing.name : roomName;

    if (mode === 'join') {
      if (!existing) return res.status(404).json({ error: `Channel "${roomName}" does not exist. Tap Create first.` });
      const requiredPin = channelPins.get(key);
      if (requiredPin !== undefined && requiredPin !== pin) {
        return res.status(403).json({ error: `PIN required or incorrect for channel "${canonicalName}".` });
      }
      if (existing.permanent) {
        await roomService.createRoom({ name: canonicalName, emptyTimeout: 300 }).catch(() => {});
      }
    }

    if (mode === 'create') {
      if (existing) return res.status(409).json({ error: `Channel "${canonicalName}" already exists. Use Join instead.` });
      await roomService.createRoom({ name: roomName, emptyTimeout: 60 });
      if (pin.length > 0) channelPins.set(key, pin);
      else channelPins.delete(key);
      roomCache.set(key, {
        name: roomName,
        numParticipants: 1,
        participants: [authenticatedUser],
        hasPin: pin.length > 0,
        permanent: false,
        createdAt: Date.now(),
      });
    }

    const at = new AccessToken(API_KEY, API_SECRET, { identity: authenticatedUser });
    at.addGrant({ roomJoin: true, room: canonicalName, canPublish: true, canSubscribe: true });
    return res.json({ token: await at.toJwt(), hasPin: channelPins.has(key) });
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

app.post('/mute-track', async (req, res) => {
  const authenticatedUser = getAuthenticatedUser(String(req.headers.authorization ?? ''));
  if (!authenticatedUser) return res.status(401).json({ error: 'Session expired' });

  const roomName = String(req.body?.roomName ?? '').trim();
  const trackSid = String(req.body?.trackSid ?? '').trim();
  const muted = Boolean(req.body?.muted);
  if (!roomName || !trackSid) return res.status(400).json({ error: 'roomName and trackSid are required' });

  try {
    await roomService.mutePublishedTrack(roomName, authenticatedUser, trackSid, muted);
    return res.json({ ok: true, muted });
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message });
  }
});

app.get('/rooms', async (_req, res) => {
  await syncRoomsFromLiveKit();
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.json({
    rooms: Array.from(roomCache.values()).map(({ name, numParticipants, participants, hasPin, permanent }) => ({
      name,
      numParticipants,
      participants,
      hasPin,
      permanent,
    })),
  });
});

registerAdminRoutes(app, { whitelistPath: WHITELIST_PATH, channelsPath: CHANNELS_PATH, roomService, activeSessions, channelPins, getRoomsSnapshot: async () => { await syncRoomsFromLiveKit(); return Array.from(roomCache.values()); }, loadWhitelistUsers, loadPermanentChannels });
app.listen(3001, '0.0.0.0', () => console.log('Token server running on 0.0.0.0:3001'));
