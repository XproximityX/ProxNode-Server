import fs from 'fs';
import path from 'path';
import type { Account, PlanType } from './accounts';

export type Tier = 'free' | 'pro';

export interface UserRecord {
  username: string;
  /** Plain password of a users.txt account; '' for accounts created through /auth/register. */
  password: string;
  tier: Tier;
  wanUsedSec: number;
  /** UTC day (YYYY-MM-DD) that wanUsedSec belongs to. */
  wanResetDate: string;
  account?: Account;
}

/** accounts.json entry. `legacy` ones only extend a users.txt line, which stays the source of everything else. */
interface StoredUser extends Omit<UserRecord, 'password'> {
  legacy: boolean;
}

export const planOf = (u: UserRecord): PlanType =>
  u.tier === 'free' ? 'FREE' : u.account?.planType === 'MONTHLY' ? 'MONTHLY' : 'LIFETIME';

export interface ChannelRecord {
  name: string;
  pin: string;
  owner: string;
}

export const WHITELIST_PATH = path.resolve(__dirname, '..', 'users.txt');
export const ACCOUNTS_PATH = path.resolve(__dirname, '..', 'accounts.json');
export const CHANNELS_PATH = path.resolve(__dirname, '..', 'channels.txt');

/** Free-tier WAN allowance per UTC day. */
export const FREE_WAN_SEC = 1800;
/** Local-only BLE mesh channels: never a cloud server, sub-channel or LiveKit room. */
export const LOCAL_CHANNELS = ['Alpha', 'Bravo'];
export const RESERVED_MESSAGE = 'Alpha and Bravo are local Bluetooth channels only: choose another name.';
/** Also true for a room name with Alpha or Bravo as one of its parts ("x / Alpha", "Bravo · y"). */
export const isReservedName = (name: string) =>
  name.split(/ \/ | · /).some((part) => LOCAL_CHANNELS.some((c) => c.toLowerCase() === part.trim().toLowerCase()));

export const todayUTC = () => new Date().toISOString().slice(0, 10);

/** Readers never see a half-written file, and a crash mid-write keeps the previous one. */
export function atomicWrite(target: string, text: string) {
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, target);
}

/** Missing file = empty. Any other read error throws, so an update can never wipe a file it failed to read. */
function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return '';
  }
}

const readLines = (file: string) => readText(file).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

/** `user:pass`, `user:pass:tier` or `user:pass:tier:usedSec:date`. Legacy passwords may contain ':'. */
function parseUser(line: string): UserRecord | null {
  const sep = line.indexOf(':');
  if (line.startsWith('#') || sep <= 0) return null;
  const username = line.slice(0, sep).trim();
  const rest = line.slice(sep + 1).trim();
  const ext = /^(.+?):(free|pro)(?::(\d+):(\d{4}-\d{2}-\d{2})?)?$/i.exec(rest);
  const password = (ext ? ext[1] : rest).trim();
  if (!username || !password) return null;
  return {
    username,
    password,
    tier: ext && ext[2].toLowerCase() === 'free' ? 'free' : 'pro',
    wanUsedSec: Number(ext?.[3] ?? 0),
    wanResetDate: ext?.[4] ?? todayUTC(),
  };
}

function readUsers() {
  const users = new Map<string, UserRecord>();
  const other: string[] = []; // comments and unparsable lines survive every rewrite
  for (const line of readLines(WHITELIST_PATH)) {
    const u = parseUser(line);
    if (u && !users.has(u.username.toLowerCase())) users.set(u.username.toLowerCase(), u);
    else other.push(line);
  }
  const stored: Record<string, StoredUser> = JSON.parse(readText(ACCOUNTS_PATH) || '{}');
  for (const [key, { legacy, ...entry }] of Object.entries(stored)) {
    const line = users.get(key);
    if (line) line.account = entry.account;
    else if (!legacy) users.set(key, { ...entry, password: '' });
  }
  // A lapsed monthly plan is a free account.
  for (const u of users.values()) {
    if (u.account?.planType === 'MONTHLY' && u.account.tierExpiresAt <= Date.now()) {
      u.tier = 'free';
      u.account.planType = 'FREE';
      u.account.tierExpiresAt = 0;
    }
  }
  return { users, other };
}

let lastUsers = new Map<string, UserRecord>();

/** Keyed by lower-case username. A transient read error returns the last good list instead of evicting everyone. */
export function loadUsers(): Map<string, UserRecord> {
  try {
    lastUsers = readUsers().users;
  } catch (err) {
    console.error('Failed to read users.txt:', err);
  }
  return lastUsers;
}

/** The only writer of users.txt and accounts.json. Synchronous read-modify-write, so requests cannot interleave. */
export function updateUsers(mutate: (users: Map<string, UserRecord>) => void) {
  const { users, other } = readUsers();
  mutate(users);
  const stored: Record<string, StoredUser> = {};
  const lines: string[] = [];
  for (const [key, { password, ...u }] of users) {
    if (password) lines.push(`${u.username}:${password}:${u.tier}:${Math.round(u.wanUsedSec)}:${u.wanResetDate}`);
    if (u.account) stored[key] = { ...u, legacy: Boolean(password) };
  }
  atomicWrite(ACCOUNTS_PATH, JSON.stringify(stored, null, 2) + '\n');
  atomicWrite(WHITELIST_PATH, [...other, ...lines].join('\n') + '\n');
}

export const wanUsedToday = (u: UserRecord) => (u.wanResetDate === todayUTC() ? u.wanUsedSec : 0);

export function addWanUsage(username: string, seconds: number) {
  updateUsers((users) => {
    const u = users.get(username.toLowerCase());
    if (!u || u.tier !== 'free') return;
    u.wanUsedSec = Math.min(FREE_WAN_SEC, wanUsedToday(u) + Math.max(0, seconds));
    u.wanResetDate = todayUTC();
  });
}

function readChannels() {
  const channels = new Map<string, ChannelRecord>();
  const comments: string[] = [];
  for (const line of readLines(CHANNELS_PATH)) {
    if (line.startsWith('#')) {
      comments.push(line);
      continue;
    }
    const [name, pin = '', owner = ''] = line.split(':').map((p) => p.trim());
    if (name) channels.set(name.toLowerCase(), { name, pin, owner });
  }
  // Older servers wrote Alpha and Bravo here.
  for (const name of LOCAL_CHANNELS) channels.delete(name.toLowerCase());
  return { channels, comments };
}

let lastChannels = new Map<string, ChannelRecord>();

/** Keyed by lower-case name. Never contains Alpha or Bravo. */
export function loadPermanentChannels(): Map<string, ChannelRecord> {
  try {
    lastChannels = readChannels().channels;
  } catch (err) {
    console.error('Failed to read channels.txt:', err);
  }
  return lastChannels;
}

export function updateChannels(mutate: (channels: Map<string, ChannelRecord>) => void) {
  const { channels, comments } = readChannels();
  mutate(channels);
  const lines = Array.from(channels.values()).map((c) =>
    c.owner ? `${c.name}:${c.pin}:${c.owner}` : c.pin ? `${c.name}:${c.pin}` : c.name
  );
  atomicWrite(CHANNELS_PATH, [...comments, ...lines].join('\n') + '\n');
}
