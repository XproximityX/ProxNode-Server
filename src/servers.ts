/**
 * Region -> category -> server -> sub-categories -> voice channels. Regions and categories are fixed; sub-categories
 * ("folders") and voice channels ("sub-channels") belong to one server. Every region has four built-in landing hubs, each with a permanent Lobby.
 * channels.txt stays the source of the other permanent channels (each one is a server with a 'Main' sub-channel);
 * servers.json holds user-created servers and what was added inside hubs and permanent channels. This process is
 * the only writer of both JSON files.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { RESERVED_MESSAGE, atomicWrite, isReservedName, loadPermanentChannels } from './store';

const SERVERS_PATH = path.resolve(__dirname, '..', 'servers.json');
const CONFIG_PATH = path.resolve(__dirname, '..', 'server-config.json');

export const REGIONS = ['AU/NZ', 'US/NA', 'UK', 'EU', 'Global'] as const;
export type Region = (typeof REGIONS)[number];
/** Also the names of the landing hubs of every region. 'Corporate' waits for ProxHub. */
export const CATEGORIES = ['Public', 'Industry & Trades', 'Outdoor & Marine', 'Off-Grid & Lifestyle'] as const;
export type Category = (typeof CATEGORIES)[number];
/** For servers stored before regions existed, and new ones that name none. */
const DEFAULT_REGION: Region = 'AU/NZ';
const OLD_CATEGORIES: Record<string, Category> = {
  'Industrial & Trades': 'Industry & Trades',
  'Off-Grid & Prep': 'Off-Grid & Lifestyle',
};
export type Visibility = 'listed' | 'unlisted';
/** Sub-categories nest this deep inside a server, e.g. Company -> Branch -> Site -> Plant. */
export const MAX_FOLDER_DEPTH = 4;
const MAX_FOLDER_NAME = 24;
export const MAX_FOLDERS_PER_SERVER = 32;
export const MAX_FOLDERS_PER_USER = 32;

/** A sub-category of one server. `path` runs from the server's root down to the folder itself. */
export interface Folder {
  id: string;
  path: string[];
  createdBy: string;
  createdAt: number;
  /** Last time it was made or held something: an empty folder goes after the retention time. */
  lastActiveAt: number;
}

export const MAIN = 'Main';
const MAIN_ID = 'main';
export const LOBBY = 'Lobby';
const LOBBY_ID = 'lobby';
const HUB_SEPARATOR = ' · ';
const HOUR_MS = 3600_000;
/** Phones keep a joined channel in "Recent" this long, so a record is not erased sooner. */
const CLIENT_MEMORY_HOURS = 72;
export const DEFAULT_RETENTION_HOURS = 24;
export const MAX_RETENTION_HOURS = 720;
export const MAX_SERVERS_PER_USER = 1;
/** Including Main. */
export const MAX_SUBCHANNELS_PER_SERVER = 8;
/** Including Lobby. A hub is shared by everyone in its region. */
export const MAX_SUBCHANNELS_PER_HUB = 32;
const MAX_SERVER_NAME = 32;
const MAX_SUB_NAME = 24;
/** Same limit as a channel created through /token. */
const MAX_ROOM_KEY = 40;
const MAX_HUB_ROOM_KEY = 64;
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
  /** The sub-category it sits in; empty at the server's root. */
  folderPath: string[];
}

export interface VoiceServer {
  id: string;
  name: string;
  region: Region;
  isLandingHub?: boolean;
  category: Category;
  visibility: Visibility;
  pin?: string;
  permanent: boolean;
  createdBy: string;
  createdAt: number;
  lastActiveAt: number;
  folders: Folder[];
  subChannels: SubChannel[];
}

/** `legacy` entries only add sub-categories and sub-channels to a landing hub (same id) or a channels.txt channel (same name). */
type Stored = VoiceServer & { legacy?: boolean };

export class TreeError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * LiveKit room and mesh channel name. The mesh carries only the first 24 bytes, so a hub puts a sub-channel's own
 * name first: behind "region · hub" it would be cut off, and a hub's sub-channels would hear each other.
 */
export function roomKeyOf(server: Pick<VoiceServer, 'name' | 'region' | 'isLandingHub'>, sub: Pick<SubChannel, 'name'>) {
  if (!server.isLandingHub) return sub.name === MAIN ? server.name : `${server.name} / ${sub.name}`;
  const hub: string[] = [server.region, server.name];
  return (sub.name === LOBBY ? [...hub, LOBBY] : [sub.name, ...hub]).join(HUB_SEPARATOR);
}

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

/**
 * Brings older servers.json up to date and drops what used the now reserved names. Sub-categories that used to sit
 * between a category and its servers are dropped: their servers move up into the category.
 */
function upgrade(list: Stored[]): Stored[] {
  return list
    .filter((s) => !isReservedName(s.name))
    .map((old) => {
      const { subCategories: _dropped, ...s } = old as Stored & { subCategories?: unknown };
      return {
        ...s,
        region: REGIONS.find((r) => r === s.region) ?? DEFAULT_REGION,
        category: CATEGORIES.find((c) => c === s.category) ?? OLD_CATEGORIES[s.category] ?? 'Public',
        // Stored as 'public' before the rename to 'listed'.
        visibility: s.visibility === 'unlisted' ? ('unlisted' as const) : ('listed' as const),
        folders: s.folders ?? [],
        subChannels: s.subChannels
          .filter((c) => !isReservedName(c.name))
          .map((c) => ({ ...c, folderPath: c.folderPath ?? [] })),
      };
    });
}

const file = readJson<{ servers?: Stored[] }>(SERVERS_PATH, {});
const stored: Stored[] = upgrade(file.servers ?? []);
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

const HUBS = REGIONS.flatMap((region, r) => CATEGORIES.map((category, c) => ({ id: `hub-${r}-${c}`, region, category })));
const isHubId = (id: string) => HUBS.some((h) => h.id === id);

const overlayOf = (name: string) =>
  stored.find((s) => s.legacy && !isHubId(s.id) && s.name.toLowerCase() === name.toLowerCase());

/** The stored record that holds what was added inside a server. */
const entryOf = (server: VoiceServer) =>
  server.permanent && !server.isLandingHub ? overlayOf(server.name) : stored.find((s) => s.id === server.id);

function listHubs(): VoiceServer[] {
  return HUBS.map(({ id, region, category }): VoiceServer => {
    const overlay = stored.find((s) => s.id === id);
    const lastActiveAt = overlay?.lastActiveAt ?? 0;
    const lobby: SubChannel = { id: LOBBY_ID, name: LOBBY, permanent: true, createdBy: '', createdAt: 0, lastActiveAt, folderPath: [] };
    return {
      id,
      name: category,
      region,
      isLandingHub: true,
      category,
      visibility: 'listed',
      permanent: true,
      createdBy: '',
      createdAt: 0,
      lastActiveAt,
      folders: overlay?.folders ?? [],
      subChannels: [lobby, ...(overlay?.subChannels ?? [])],
    };
  });
}

/** Landing hubs first, then permanent channels, then user-created servers. */
export function listServers(): VoiceServer[] {
  const permanent = Array.from(loadPermanentChannels().values()).map((c): VoiceServer => {
    const overlay = overlayOf(c.name);
    const lastActiveAt = Math.max(overlay?.lastActiveAt ?? 0, legacyActivity.get(c.name.toLowerCase()) ?? 0);
    const main: SubChannel = { id: MAIN_ID, name: MAIN, permanent: true, createdBy: c.owner, createdAt: 0, lastActiveAt, folderPath: [] };
    return {
      id: legacyId(c.name),
      name: c.name,
      region: DEFAULT_REGION,
      category: 'Public',
      visibility: 'listed',
      ...(c.pin ? { pin: c.pin } : {}),
      permanent: true,
      createdBy: c.owner,
      createdAt: overlay?.createdAt ?? 0,
      lastActiveAt,
      folders: overlay?.folders ?? [],
      subChannels: [main, ...(overlay?.subChannels ?? [])],
    };
  });
  return [...listHubs(), ...permanent, ...stored.filter((s) => !s.legacy)];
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
      const key = roomKeyOf(server, sub);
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
    const entry = entryOf(ref.server);
    if (ref.server.permanent && !ref.server.isLandingHub && ref.sub.id === MAIN_ID) legacyActivity.set(key, now);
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
  const stale = (server: VoiceServer, sub: SubChannel) =>
    !sub.permanent && activeCount(roomKeyOf(server, sub).toLowerCase()) === 0 && now - sub.lastActiveAt >= holdMs();
  let changed = false;
  for (let i = stored.length - 1; i >= 0; i--) {
    const s = stored[i];
    // Main lives as long as its server.
    const others = s.subChannels.filter((sub) => sub.name !== MAIN);
    const dead = others.filter((sub) => stale(s, sub));
    if (dead.length > 0) {
      s.subChannels = s.subChannels.filter((sub) => !dead.includes(sub));
      changed = true;
    }
    const orphan = s.legacy && !isHubId(s.id) && !loadPermanentChannels().has(s.name.toLowerCase());
    const gone = s.legacy
      ? orphan || (s.subChannels.length === 0 && s.folders.length === 0)
      : !s.permanent && s.subChannels.every((sub) => sub.name === MAIN && stale(s, sub));
    if (gone) {
      stored.splice(i, 1);
      changed = true;
    }
  }
  // A folder that holds a channel or a folder stays; an empty one goes after the retention time.
  for (const s of stored) {
    for (const folder of [...s.folders].sort((a, b) => b.path.length - a.path.length)) {
      const used = s.subChannels.some((c) => isInside(c.folderPath, folder.path))
        || s.folders.some((f) => f !== folder && isInside(f.path, folder.path));
      if (used) {
        if (now - folder.lastActiveAt >= ACTIVITY_WRITE_MS) {
          folder.lastActiveAt = now;
          changed = true;
        }
      } else if (now - folder.lastActiveAt >= retentionHours * HOUR_MS) {
        s.folders = s.folders.filter((f) => f !== folder);
        changed = true;
      }
    }
  }
  if (changed) save();
}

const samePath = (a: string[], b: string[]) => a.length === b.length && a.every((s, i) => s.toLowerCase() === b[i].toLowerCase());
/** True if `path` is the folder or somewhere below it. */
const isInside = (path: string[], folder: string[]) => path.length >= folder.length && samePath(path.slice(0, folder.length), folder);

function cleanRegion(raw: unknown): Region {
  const wanted = String(raw ?? '').trim() || DEFAULT_REGION;
  const region = REGIONS.find((r) => r === wanted);
  if (!region) throw new TreeError(400, `Unknown region "${wanted}". Choose: ${REGIONS.join(', ')}`);
  return region;
}

function cleanCategory(raw: unknown): Category {
  const wanted = String(raw ?? '').trim() || 'Public';
  const category = CATEGORIES.find((c) => c === wanted);
  if (!category) throw new TreeError(400, `Unknown category "${wanted}". Choose: ${CATEGORIES.join(', ')}`);
  return category;
}

/** The path of an existing folder of this server, as it is spelled there; [] is the server's root. */
function existingPath(server: VoiceServer, raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new TreeError(400, 'The sub-category path must be a list of names');
  if (raw.length === 0) return [];
  const wanted = raw.map((s) => String(s).trim());
  const folder = server.folders.find((f) => samePath(f.path, wanted));
  if (!folder) throw new TreeError(404, `"${server.name}" has no sub-category "${wanted.join(' > ')}"`);
  return folder.path;
}

/** The server something is being added to. `user` null is the admin, who needs no PIN. */
function openServer(serverId: string, pin: string, user: string | null): VoiceServer {
  const server = listServers().find((s) => s.id === serverId);
  if (!server) throw new TreeError(404, 'That server no longer exists');
  if (user !== null && server.pin && server.pin !== pin) throw new TreeError(403, `PIN required or incorrect for server "${server.name}".`);
  return server;
}

/** The record to add to, created for a hub or permanent channel that has none yet. */
function writableEntry(server: VoiceServer, now: number): Stored {
  let entry = entryOf(server);
  if (!entry) {
    entry = { ...server, legacy: true, pin: undefined, createdAt: now, folders: [], subChannels: [] };
    stored.push(entry);
  }
  entry.lastActiveAt = now;
  return entry;
}

/** Adds sub-category `name` to a server, at its root or under the existing sub-category `parentPath`. */
export function addFolder(serverId: string, rawName: unknown, parentPath: unknown, pin: string, user: string | null): VoiceServer {
  const server = openServer(serverId, pin, user);
  const parent = existingPath(server, parentPath);
  if (parent.length >= MAX_FOLDER_DEPTH) throw new TreeError(400, `Sub-categories go ${MAX_FOLDER_DEPTH} levels deep at most`);
  const path = [...parent, cleanName(rawName, 'Sub-category name', MAX_FOLDER_NAME)];
  if (server.folders.some((f) => samePath(f.path, path))) throw new TreeError(409, `"${path.join(' > ')}" already exists`);
  if (server.folders.length >= MAX_FOLDERS_PER_SERVER) {
    throw new TreeError(403, `Maximum of ${MAX_FOLDERS_PER_SERVER} sub-categories per server reached.`);
  }
  if (user !== null) {
    const self = user.toLowerCase();
    const made = stored.reduce((sum, s) => sum + s.folders.filter((f) => f.createdBy.toLowerCase() === self).length, 0);
    if (made >= MAX_FOLDERS_PER_USER) throw new TreeError(403, `Maximum of ${MAX_FOLDERS_PER_USER} sub-categories per account reached.`);
  }
  const now = Date.now();
  writableEntry(server, now).folders.push({ id: newId('dir'), path, createdBy: user ?? server.createdBy, createdAt: now, lastActiveAt: now });
  save();
  return listServers().find((s) => s.id === serverId)!;
}

/** Removes a sub-category and the empty ones under it. */
export function removeFolder(serverId: string, folderId: string) {
  const server = listServers().find((s) => s.id === serverId);
  const folder = server?.folders.find((f) => f.id === folderId);
  const entry = server && entryOf(server);
  if (!server || !folder || !entry) throw new TreeError(404, 'Not found');
  if (server.subChannels.some((c) => isInside(c.folderPath, folder.path))) {
    throw new TreeError(409, 'Delete the voice channels inside it first');
  }
  entry.folders = entry.folders.filter((f) => !isInside(f.path, folder.path));
  save();
}

/** Shown to everyone: permanent, in use or used within the retention time. */
function isFresh(server: VoiceServer, sub: SubChannel, activeCount: (key: string) => number) {
  return sub.permanent
    || activeCount(roomKeyOf(server, sub).toLowerCase()) > 0
    || Date.now() - sub.lastActiveAt < retentionHours * HOUR_MS;
}

/** Without the PIN and without names of who is inside. */
export function publicView(server: VoiceServer, subs: SubChannel[], activeCount: (key: string) => number) {
  return {
    id: server.id,
    name: server.name,
    region: server.region,
    isLandingHub: Boolean(server.isLandingHub),
    category: server.category,
    visibility: server.visibility,
    hasPin: Boolean(server.pin),
    permanent: server.permanent,
    lastActiveAt: server.lastActiveAt,
    /** All that count against the limit, also those `subs` leaves out. */
    subChannelCount: server.subChannels.length,
    folders: server.folders.map(({ id, path }) => ({ id, path })),
    subChannels: subs.map((sub) => {
      const roomKey = roomKeyOf(server, sub);
      return {
        id: sub.id,
        name: sub.name,
        folderPath: sub.folderPath,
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
    const fresh = server.subChannels.filter((sub) => isFresh(server, sub, activeCount));
    if (!server.permanent && (server.visibility !== 'listed' || fresh.length === 0)) return [];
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
  // A hub shares its name with four others: only its room names tell them apart.
  return listServers().find((s) => !s.isLandingHub && s.name.toLowerCase() === q) ?? treeRooms().get(q)?.server;
}

function cleanName(raw: unknown, what: string, max: number): string {
  const name = String(raw ?? '').trim().replace(/ {2,}/g, ' ');
  // '/' joins server and sub-channel; ':' and '#' belong to channels.txt, '|' to the native PIN table.
  // '·' joins the parts of a landing hub's room names.
  if (name.length < 2 || name.length > max || /^#|[/:|·\x00-\x1f\x7f]/.test(name)) {
    throw new TreeError(400, `${what} must be 2-${max} characters without / : | ·`);
  }
  if (isReservedName(name)) throw new TreeError(400, RESERVED_MESSAGE);
  return name;
}

/** `taken` holds every room name that already exists. */
function assertFreeKey(key: string, taken: Iterable<string>, max = MAX_ROOM_KEY) {
  if (key.length > max) throw new TreeError(400, `"${key}" is too long (${max} characters at most)`);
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
  if (CATEGORIES.some((c) => c.toLowerCase() === name.toLowerCase())) {
    throw new TreeError(409, `"${name}" is a Regional Landing Server`);
  }
  const region = cleanRegion(input.region);
  const category = cleanCategory(input.category);
  // Apps and Managers from before the rename send 'public'.
  const wanted = String(input.visibility ?? '').trim() || 'listed';
  const visibility = wanted === 'public' ? 'listed' : wanted;
  if (visibility !== 'listed' && visibility !== 'unlisted') throw new TreeError(400, 'Visibility must be listed or unlisted');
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
    region,
    category,
    visibility,
    ...(pin ? { pin } : {}),
    permanent: false,
    createdBy: user,
    createdAt: now,
    lastActiveAt: now,
    folders: [],
    subChannels: [{ id: MAIN_ID, name: MAIN, permanent: false, createdBy: user, createdAt: now, lastActiveAt: now, folderPath: [] }],
  };
  stored.push(server);
  save();
  return server;
}

/** `folderPath` names an existing sub-category of the server; empty puts the channel at its root. */
export function addSubChannel(
  serverId: string, rawName: unknown, folderPath: unknown, pin: string, user: string | null, taken: Iterable<string>,
): VoiceServer {
  const server = openServer(serverId, pin, user);
  const folder = existingPath(server, folderPath);
  const name = cleanName(rawName, 'Sub-channel name', MAX_SUB_NAME);
  const builtIn = server.isLandingHub ? [MAIN, LOBBY] : [MAIN];
  if (builtIn.some((n) => n.toLowerCase() === name.toLowerCase())) {
    throw new TreeError(409, `Every server already has ${server.isLandingHub ? LOBBY : MAIN}`);
  }
  const limit = server.isLandingHub ? MAX_SUBCHANNELS_PER_HUB : MAX_SUBCHANNELS_PER_SERVER;
  if (server.subChannels.length >= limit) {
    throw new TreeError(403, `Maximum of ${limit} sub-channels per server reached.`);
  }
  // A hub's room names carry the region and hub as well.
  assertFreeKey(roomKeyOf(server, { name }), taken, server.isLandingHub ? MAX_HUB_ROOM_KEY : MAX_ROOM_KEY);
  const now = Date.now();
  const entry = writableEntry(server, now);
  const createdBy = user ?? server.createdBy;
  entry.subChannels.push({ id: newId('sub'), name, permanent: false, createdBy, createdAt: now, lastActiveAt: now, folderPath: folder });
  save();
  return listServers().find((s) => s.id === serverId)!;
}

/** Room names that went with it. */
export function removeSubChannel(serverId: string, subId: string): string[] {
  const server = listServers().find((s) => s.id === serverId);
  const sub = server?.subChannels.find((s) => s.id === subId);
  if (!server || !sub) throw new TreeError(404, 'Not found');
  if (sub.id === MAIN_ID || sub.id === LOBBY_ID) throw new TreeError(400, `${sub.name} goes only with its server`);
  const entry = entryOf(server);
  if (entry) entry.subChannels = entry.subChannels.filter((s) => s.id !== subId);
  save();
  return [roomKeyOf(server, sub)];
}

/** Forgets a user-created server, or what was added to a permanent channel. Returns their room names. */
export function removeStored(name: string): string[] {
  const i = stored.findIndex((s) => !isHubId(s.id) && s.name.toLowerCase() === name.toLowerCase());
  legacyActivity.delete(name.toLowerCase());
  if (i < 0) return [];
  const [gone] = stored.splice(i, 1);
  save();
  return gone.subChannels.map((sub) => roomKeyOf(gone, sub));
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
