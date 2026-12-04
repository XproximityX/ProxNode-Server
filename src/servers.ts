/**
 * Server -> sub-channel tree. channels.txt stays the source of the permanent channels (each one is a server in
 * 'General' with a 'Main' sub-channel); servers.json holds user-created servers and the sub-channels added to
 * permanent ones. This process is the only writer of both JSON files.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { atomicWrite, loadPermanentChannels } from './store';

const SERVERS_PATH = path.resolve(__dirname, '..', 'servers.json');
const CONFIG_PATH = path.resolve(__dirname, '..', 'server-config.json');

export const CATEGORIES = ['Industrial & Trades', 'Off-Grid & Prep', 'Outdoor & Marine', 'General', 'Corporate'] as const;
export type Category = (typeof CATEGORIES)[number];
/** 'Corporate' is kept for servers that already have it, but no new one can be put there. */
export const NEW_CATEGORIES: readonly Category[] = CATEGORIES.filter((c) => c !== 'Corporate');
export type Visibility = 'public' | 'unlisted';

export const MAIN = 'Main';
const MAIN_ID = 'main';
const HOUR_MS = 3600_000;
/** Phones keep a joined channel in "Recent" this long, so a record is not erased sooner. */
const CLIENT_MEMORY_HOURS = 72;
export const DEFAULT_RETENTION_HOURS = 24;
export const MAX_RETENTION_HOURS = 720;
export const MAX_SERVERS_PER_USER = 1;
/** Including Main. */
export const MAX_SUBCHANNELS_PER_SERVER = 8;
const MAX_SERVER_NAME = 32;
const MAX_SUB_NAME = 24;
/** Same limit as a channel created through /token. */
const MAX_ROOM_KEY = 40;
/** The mesh carries this many bytes of a channel name, and keys PIN tags by them. */
const WIRE_BYTES = 24;
/** Longer, and "name / sub" is cut off before the sub-channel name starts: no sub-channel could ever be added. */
const MAX_SERVER_NAME_BYTES = WIRE_BYTES - ' / '.length - 1;
/** Activity alone is written at most this often. */
const ACTIVITY_WRITE_MS = 60_000;

export interface SubChannel {
  id: string;
  name: string;
  permanent: boolean;
  createdBy: string;
  createdAt: number;
  lastActiveAt: number;
}

export interface VoiceServer {
  id: string;
  name: string;
  category: Category;
  visibility: Visibility;
  pin?: string;
  permanent: boolean;
  createdBy: string;
  createdAt: number;
  lastActiveAt: number;
  subChannels: SubChannel[];
}

/** `legacy` entries only add sub-channels to a channels.txt channel of the same name. */
type Stored = VoiceServer & { legacy?: boolean };

export class TreeError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export const roomKeyOf = (serverName: string, subName: string) =>
  subName === MAIN ? serverName : `${serverName} / ${subName}`;

const wireKey = (name: string) => Buffer.from(name.toLowerCase(), 'utf8').subarray(0, WIRE_BYTES).toString('hex');

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch (err) {
    // Anything but "not there yet" stops the server: carrying on would overwrite the file.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return fallback;
  }
}

const stored: Stored[] = readJson<{ servers?: Stored[] }>(SERVERS_PATH, {}).servers ?? [];
let retentionHours = clampHours(readJson<{ emptyRetentionHours?: number }>(CONFIG_PATH, {}).emptyRetentionHours);
let lastWrite = 0;
let dirty = false;
/** Activity of the Main channel of permanent channels without an entry in servers.json. */
const legacyActivity = new Map<string, number>();

function clampHours(value: unknown): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? Math.min(MAX_RETENTION_HOURS, n) : DEFAULT_RETENTION_HOURS;
}

export const emptyRetentionHours = () => retentionHours;

export function setEmptyRetentionHours(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_RETENTION_HOURS) {
    throw new TreeError(400, `Retention must be 1-${MAX_RETENTION_HOURS} hours`);
  }
  atomicWrite(CONFIG_PATH, JSON.stringify({ emptyRetentionHours: n }, null, 2) + '\n');
  retentionHours = n;
  return n;
}

function save() {
  atomicWrite(SERVERS_PATH, JSON.stringify({ servers: stored }, null, 2) + '\n');
  lastWrite = Date.now();
  dirty = false;
}

const legacyId = (name: string) => `ch-${crypto.createHash('sha1').update(name.toLowerCase()).digest('hex').slice(0, 10)}`;

const overlayOf = (name: string) => stored.find((s) => s.legacy && s.name.toLowerCase() === name.toLowerCase());

/** Permanent channels first, then user-created servers. */
export function listServers(): VoiceServer[] {
  const permanent = Array.from(loadPermanentChannels().values()).map((c): VoiceServer => {
    const overlay = overlayOf(c.name);
    const lastActiveAt = Math.max(overlay?.lastActiveAt ?? 0, legacyActivity.get(c.name.toLowerCase()) ?? 0);
    const main: SubChannel = { id: MAIN_ID, name: MAIN, permanent: true, createdBy: c.owner, createdAt: 0, lastActiveAt };
    return {
      id: legacyId(c.name),
      name: c.name,
      category: 'General',
      visibility: 'public',
      ...(c.pin ? { pin: c.pin } : {}),
      permanent: true,
      createdBy: c.owner,
      createdAt: overlay?.createdAt ?? 0,
      lastActiveAt,
      subChannels: [main, ...(overlay?.subChannels ?? [])],
    };
  });
  return [...permanent, ...stored.filter((s) => !s.legacy)];
}

export interface RoomRef {
  key: string;
  server: VoiceServer;
  sub: SubChannel;
}

/** Every room of the tree, keyed by lower-case room name. */
export function treeRooms(): Map<string, RoomRef> {
  const out = new Map<string, RoomRef>();
  for (const server of listServers()) {
    for (const sub of server.subChannels) {
      const key = roomKeyOf(server.name, sub.name);
      if (!out.has(key.toLowerCase())) out.set(key.toLowerCase(), { key, server, sub });
    }
  }
  return out;
}

/** Notes that these rooms (lower-case) are in use now. */
export function touchRooms(keys: Iterable<string>) {
  const rooms = treeRooms();
  const now = Date.now();
  for (const key of keys) {
    const ref = rooms.get(key);
    if (!ref) continue;
    const permanentChannel = loadPermanentChannels().get(ref.server.name.toLowerCase());
    const entry = permanentChannel ? overlayOf(ref.server.name) : stored.find((s) => s.id === ref.server.id);
    if (permanentChannel && ref.sub.id === MAIN_ID) legacyActivity.set(key, now);
    if (!entry) continue;
    entry.lastActiveAt = now;
    const sub = entry.subChannels.find((s) => s.id === ref.sub.id);
    if (sub) sub.lastActiveAt = now;
    dirty = true;
  }
  if (dirty && now - lastWrite >= ACTIVITY_WRITE_MS) save();
}

const holdMs = () => Math.max(retentionHours, CLIENT_MEMORY_HOURS) * HOUR_MS;

/**
 * Erases what has been empty for longer than any phone remembers it. Leaving the public list happens much
 * earlier (emptyRetentionHours), but until this the exact name still rejoins it.
 */
export function purgeExpired(activeCount: (key: string) => number) {
  const now = Date.now();
  const stale = (serverName: string, sub: SubChannel) =>
    !sub.permanent && activeCount(roomKeyOf(serverName, sub.name).toLowerCase()) === 0 && now - sub.lastActiveAt >= holdMs();
  let changed = false;
  for (let i = stored.length - 1; i >= 0; i--) {
    const s = stored[i];
    // Main lives as long as its server.
    const others = s.subChannels.filter((sub) => sub.name !== MAIN);
    const dead = others.filter((sub) => stale(s.name, sub));
    if (dead.length > 0) {
      s.subChannels = s.subChannels.filter((sub) => !dead.includes(sub));
      changed = true;
    }
    const orphan = s.legacy && !loadPermanentChannels().has(s.name.toLowerCase());
    const gone = s.legacy
      ? orphan || s.subChannels.length === 0
      : !s.permanent && s.subChannels.every((sub) => sub.name === MAIN && stale(s.name, sub));
    if (gone) {
      stored.splice(i, 1);
      changed = true;
    }
  }
  if (changed) save();
}

/** Shown to everyone: permanent, in use or used within the retention time. */
function isFresh(serverName: string, sub: SubChannel, activeCount: (key: string) => number) {
  return sub.permanent
    || activeCount(roomKeyOf(serverName, sub.name).toLowerCase()) > 0
    || Date.now() - sub.lastActiveAt < retentionHours * HOUR_MS;
}

/** Without the PIN and without names of who is inside. */
export function publicView(server: VoiceServer, subs: SubChannel[], activeCount: (key: string) => number) {
  return {
    id: server.id,
    name: server.name,
    category: server.category,
    visibility: server.visibility,
    hasPin: Boolean(server.pin),
    permanent: server.permanent,
    lastActiveAt: server.lastActiveAt,
    /** All that count against the limit, also those `subs` leaves out. */
    subChannelCount: server.subChannels.length,
    subChannels: subs.map((sub) => {
      const roomKey = roomKeyOf(server.name, sub.name);
      return {
        id: sub.id,
        name: sub.name,
        roomKey,
        permanent: sub.permanent,
        lastActiveAt: sub.lastActiveAt,
        activeCount: activeCount(roomKey.toLowerCase()),
      };
    }),
  };
}

/** The tree of the Active browser. */
export function browseView(activeCount: (key: string) => number) {
  return listServers().flatMap((server) => {
    const fresh = server.subChannels.filter((sub) => isFresh(server.name, sub, activeCount));
    if (!server.permanent && (server.visibility !== 'public' || fresh.length === 0)) return [];
    const subs = server.subChannels.filter((sub) => sub.name === MAIN || fresh.includes(sub));
    return [publicView(server, subs, activeCount)];
  });
}

/**
 * Names of the servers that count against this user's limit: every one not yet erased, listed or not, and
 * permanent channels the user made before the server tree.
 */
export function ownedServerNames(user: string): string[] {
  const self = user.toLowerCase();
  return listServers().filter((s) => s.createdBy.toLowerCase() === self).map((s) => s.name);
}

/** This user's own servers with every sub-channel, also when unlisted or hidden from the public tree. */
export function ownedView(user: string, activeCount: (key: string) => number) {
  const self = user.toLowerCase();
  return listServers()
    .filter((s) => s.createdBy.toLowerCase() === self)
    .map((s) => publicView(s, s.subChannels, activeCount));
}

/** Exact server or room name, whether listed or not. */
export function lookupServer(query: string): VoiceServer | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  return listServers().find((s) => s.name.toLowerCase() === q) ?? treeRooms().get(q)?.server;
}

function cleanName(raw: unknown, what: string, max: number): string {
  const name = String(raw ?? '').trim().replace(/ {2,}/g, ' ');
  // '/' joins server and sub-channel; ':' and '#' belong to channels.txt, '|' to the native PIN table.
  if (name.length < 2 || name.length > max || /^#|[/:|\x00-\x1f\x7f]/.test(name)) {
    throw new TreeError(400, `${what} must be 2-${max} characters without / : |`);
  }
  return name;
}

/** `taken` holds every room name that already exists. */
function assertFreeKey(key: string, taken: Iterable<string>) {
  if (key.length > MAX_ROOM_KEY) throw new TreeError(400, `"${key}" is too long (${MAX_ROOM_KEY} characters at most)`);
  const wire = wireKey(key);
  for (const other of taken) {
    if (other.toLowerCase() === key.toLowerCase()) throw new TreeError(409, `"${key}" already exists`);
    if (wireKey(other) === wire) {
      throw new TreeError(409, `"${key}" is too similar to "${other}": the mesh would mix them up. Shorten or change it.`);
    }
  }
}

/** True if a new channel of this name would be mistaken for an existing one over BLE. */
export function clashesOnMesh(name: string, taken: Iterable<string>) {
  try {
    assertFreeKey(name, taken);
    return false;
  } catch {
    return true;
  }
}

const newId = (prefix: string) => `${prefix}-${crypto.randomBytes(6).toString('hex')}`;

/** `asAdmin`: the Manager may create without an owner. An owner it names is still held to the limit. */
export function createServer(input: Record<string, unknown>, user: string, taken: Iterable<string>, asAdmin = false): VoiceServer {
  const name = cleanName(input.name, 'Server name', MAX_SERVER_NAME);
  if (Buffer.byteLength(name, 'utf8') > MAX_SERVER_NAME_BYTES) {
    throw new TreeError(400, `Server name is too long for the mesh: ${MAX_SERVER_NAME_BYTES} letters at most`);
  }
  const category = NEW_CATEGORIES.find((c) => c === input.category);
  if (!category) throw new TreeError(400, 'Unknown category');
  const visibility = input.visibility;
  if (visibility !== 'public' && visibility !== 'unlisted') throw new TreeError(400, 'Visibility must be public or unlisted');
  const pin = String(input.pin ?? '').trim();
  if (pin && !/^\d{4}$/.test(pin)) throw new TreeError(400, 'The PIN must be 4 digits, or leave it empty');
  if (!(asAdmin && !user) && ownedServerNames(user).length >= MAX_SERVERS_PER_USER) {
    throw new TreeError(403, `Your plan allows ${MAX_SERVERS_PER_USER} server per account.`);
  }
  assertFreeKey(name, taken);
  const now = Date.now();
  const server: VoiceServer = {
    id: newId('srv'),
    name,
    category,
    visibility,
    ...(pin ? { pin } : {}),
    permanent: false,
    createdBy: user,
    createdAt: now,
    lastActiveAt: now,
    subChannels: [{ id: MAIN_ID, name: MAIN, permanent: false, createdBy: user, createdAt: now, lastActiveAt: now }],
  };
  stored.push(server);
  save();
  return server;
}

/** `user` null is the admin, who needs no PIN. */
export function addSubChannel(serverId: string, rawName: unknown, pin: string, user: string | null, taken: Iterable<string>): VoiceServer {
  const server = listServers().find((s) => s.id === serverId);
  if (!server) throw new TreeError(404, 'That server no longer exists');
  if (user !== null && server.pin && server.pin !== pin) throw new TreeError(403, `PIN required or incorrect for server "${server.name}".`);
  const name = cleanName(rawName, 'Sub-channel name', MAX_SUB_NAME);
  if (name.toLowerCase() === MAIN.toLowerCase()) throw new TreeError(409, 'Every server already has Main');
  if (server.subChannels.length >= MAX_SUBCHANNELS_PER_SERVER) {
    throw new TreeError(403, `Maximum of ${MAX_SUBCHANNELS_PER_SERVER} sub-channels per server reached.`);
  }
  assertFreeKey(roomKeyOf(server.name, name), taken);
  const now = Date.now();
  let entry = server.permanent ? overlayOf(server.name) : stored.find((s) => s.id === serverId);
  if (!entry) {
    entry = { ...server, legacy: true, pin: undefined, createdAt: now, subChannels: [] };
    stored.push(entry);
  }
  entry.lastActiveAt = now;
  const createdBy = user ?? server.createdBy;
  entry.subChannels.push({ id: newId('sub'), name, permanent: false, createdBy, createdAt: now, lastActiveAt: now });
  save();
  return listServers().find((s) => s.id === serverId)!;
}

/** Room names that went with it. */
export function removeSubChannel(serverId: string, subId: string): string[] {
  const server = listServers().find((s) => s.id === serverId);
  const sub = server?.subChannels.find((s) => s.id === subId);
  if (!server || !sub) throw new TreeError(404, 'Not found');
  if (sub.name === MAIN) throw new TreeError(400, 'Main goes only with its server');
  const entry = server.permanent ? overlayOf(server.name) : stored.find((s) => s.id === serverId);
  if (entry) entry.subChannels = entry.subChannels.filter((s) => s.id !== subId);
  save();
  return [roomKeyOf(server.name, sub.name)];
}

/** Forgets a user-created server, or the sub-channels added to a permanent channel. Returns their room names. */
export function removeStored(name: string): string[] {
  const i = stored.findIndex((s) => s.name.toLowerCase() === name.toLowerCase());
  legacyActivity.delete(name.toLowerCase());
  if (i < 0) return [];
  const [gone] = stored.splice(i, 1);
  save();
  return gone.subChannels.map((sub) => roomKeyOf(gone.name, sub.name));
}

export const isUserServer = (name: string) => stored.some((s) => !s.legacy && s.name.toLowerCase() === name.toLowerCase());

/** The tree as the admin sees it: PINs, and how long until each empty channel leaves the list and is erased. */
export function adminView(activeCount: (key: string) => number) {
  const now = Date.now();
  return listServers().map((server) => ({
    ...publicView(server, server.subChannels, activeCount),
    pin: server.pin ?? '',
    createdBy: server.createdBy,
    subChannels: publicView(server, server.subChannels, activeCount).subChannels.map((sub) => {
      const idle = sub.permanent || sub.activeCount > 0 ? null : now - sub.lastActiveAt;
      return {
        ...sub,
        hidesInMs: idle === null ? -1 : Math.max(0, retentionHours * HOUR_MS - idle),
        erasedInMs: idle === null ? -1 : Math.max(0, holdMs() - idle),
      };
    }),
  }));
}
