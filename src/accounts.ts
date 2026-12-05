import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { SocialData } from './social';

export type PlanType = 'FREE' | 'MONTHLY' | 'LIFETIME';

export interface BoundDevice {
  deviceId: string;
  label: string;
  lastSeenAt: number;
  /** Time of this device's last sign-in: the `issuedAt` of its leases. */
  boundAt: number;
}

export interface Account {
  /** PX-XXXXXX */
  accountId: string;
  callsign: string;
  pinHash: string;
  /** '' for accounts migrated from users.txt: they have no recovery key. */
  recoveryKeyHash: string;
  planType: PlanType;
  /** Paid-through date of a MONTHLY plan; 0 otherwise. */
  tierExpiresAt: number;
  boundDevices: BoundDevice[];
  /** Paid concurrent devices (1-8); absent = 1. Free accounts always have 1. */
  seats?: number;
  /** T3 only: the Perpetual Escrow Key may be handed out. */
  escrowReleased?: boolean;
  /** Card payments: when the hold ends by itself; 0 or absent = no running hold. */
  escrowHoldUntil?: number;
  /** Absent until the account first takes part. */
  social?: SocialData;
}

export interface Lease {
  accountId: string;
  callsign: string;
  pinHash: string;
  tier: 'FREE' | 'PRO';
  planType: PlanType;
  maxDevices: number;
  allowedDeviceIds: string[];
  issuedAt: number;
  renewedAt: number;
  tierExpiresAt: number;
  sig: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const MONTHLY_MS = 35 * DAY_MS;
export const LIFETIME_MS = 5 * 365 * DAY_MS;
export const MAX_SEATS = 8;
export const clampSeats = (value: unknown) => Math.min(MAX_SEATS, Math.max(1, Math.floor(Number(value)) || 1));
export const maxDevicesOf = (account: Account | undefined, plan: PlanType) =>
  plan === 'FREE' ? 1 : clampSeats(account?.seats);

const SECRET_PATH = path.resolve(__dirname, '..', 'lease.secret');
let secret = '';

/** Created once and kept: a new secret would invalidate every device key. */
function leaseSecret(): string {
  if (secret) return secret;
  try {
    secret = fs.readFileSync(SECRET_PATH, 'utf8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (!secret) {
    secret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(SECRET_PATH, secret, { encoding: 'utf8', mode: 0o600 });
  }
  return secret;
}

const KEY_PATH = path.resolve(__dirname, '..', 'lease.ed25519.pem');
let signingKey: crypto.KeyObject | null = null;

/** Copying a PEM through Windows tools can leave it as UTF-16 or with a byte order mark. */
function readPem(file: string): string {
  const raw = fs.readFileSync(file);
  const text = raw.toString(raw[0] === 0xff && raw[1] === 0xfe ? 'utf16le' : 'utf8');
  return `${text.trim()}\n`; // trim() also drops a byte order mark
}

/** Created once and kept: its public half is built into the app, so a new key locks every installed app out of Pro. */
function leaseKey(): crypto.KeyObject {
  if (signingKey) return signingKey;
  try {
    signingKey = crypto.createPrivateKey(readPem(KEY_PATH));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    const pem = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
    fs.writeFileSync(KEY_PATH, pem, { mode: 0o600, flag: 'wx' });
    signingKey = crypto.createPrivateKey(pem);
    console.warn(`Generated a NEW lease key at ${KEY_PATH}: installed apps reject it until built with its public half.`);
  }
  return signingKey;
}

export const leaseKeyPath = KEY_PATH;

export const signText = (text: string) => crypto.sign(null, Buffer.from(text, 'utf8'), leaseKey());

/** Raw 32-byte public key, base64: the last 32 bytes of the SPKI encoding. */
export const leasePublicKey = () =>
  crypto.createPublicKey(leaseKey()).export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');

/** Must match leasePayload in Client src/services/lease.ts. */
const leasePayload = (l: Omit<Lease, 'sig'>) =>
  JSON.stringify(['lease-v2', l.accountId, l.callsign, l.pinHash, l.tier, l.planType, l.maxDevices,
    l.allowedDeviceIds, l.issuedAt, l.renewedAt, l.tierExpiresAt]);

const hmac = (text: string) => crypto.createHmac('sha256', leaseSecret()).update(text).digest('hex');
const sha256 = (text: string) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

/** Tells the devices of one account apart on air. Must match deviceTag in Client src/utils/identity.ts. */
export const deviceTag = (deviceId: string) => sha256(deviceId).slice(0, 4);
/** LiveKit identity. Usernames cannot contain ':'. */
export const participantId = (username: string, deviceId?: string) =>
  deviceId ? `${username}:${deviceTag(deviceId)}` : username;
export const usernameOf = (identity: string) => identity.replace(/:[0-9a-f]{4}$/i, '');

export function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Must match Client src/services/pinHash.ts, which checks the PIN offline. */
const PIN_ROUNDS = 1000;
export function hashPin(pin: string, salt = crypto.randomBytes(8).toString('hex')): string {
  let h = sha256(`${salt}:${pin}`);
  for (let i = 1; i < PIN_ROUNDS; i++) h = sha256(`${h}:${salt}`);
  return `s256$${salt}$${h}`;
}

export const verifyPin = (pin: string, stored: string) => {
  const [, salt] = stored.split('$');
  return Boolean(salt) && safeEqual(hashPin(pin, salt), stored);
};

const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I
const normalizeKey = (key: string) => key.toUpperCase().replace(/[^A-Z0-9]/g, '');

export function newRecoveryKey(): string {
  const chars = Array.from({ length: 12 }, () => KEY_ALPHABET[crypto.randomInt(KEY_ALPHABET.length)]).join('');
  return chars.match(/.{4}/g)!.join('-');
}

export function hashRecoveryKey(key: string, salt = crypto.randomBytes(8).toString('hex')): string {
  return `scrypt$${salt}$${crypto.scryptSync(normalizeKey(key), salt, 32).toString('hex')}`;
}

export const verifyRecoveryKey = (key: string, stored: string) => {
  const [, salt] = stored.split('$');
  return Boolean(salt) && safeEqual(hashRecoveryKey(key, salt), stored);
};

export const newAccountId = () => `PX-${String(crypto.randomInt(1_000_000)).padStart(6, '0')}`;

/** The devices that may use the account, most recently seen first. A smaller plan drops the rest. */
export function allowedDevices(account: Account, plan: PlanType): BoundDevice[] {
  return [...account.boundDevices].sort((a, b) => b.lastSeenAt - a.lastSeenAt).slice(0, maxDevicesOf(account, plan));
}

/** Signs a device in. A full account loses the device that was seen longest ago. */
export function bindDevice(account: Account, plan: PlanType, deviceId: string, label: string) {
  const now = Date.now();
  const others = account.boundDevices
    .filter((d) => d.deviceId !== deviceId)
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    .slice(0, maxDevicesOf(account, plan) - 1);
  account.boundDevices = [...others, { deviceId, label, lastSeenAt: now, boundAt: now }];
}

/** Lets a device renew its session without the PIN and without binding again. Dies when the PIN changes. */
export const deviceKey = (account: Account, deviceId: string) =>
  hmac(`device|${account.accountId}|${deviceId}|${account.pinHash}`);

export function signLease(account: Account, plan: PlanType, deviceId: string): Lease {
  const now = Date.now();
  const allowed = allowedDevices(account, plan);
  const body = {
    accountId: account.accountId,
    callsign: account.callsign,
    pinHash: account.pinHash,
    tier: plan === 'FREE' ? ('FREE' as const) : ('PRO' as const),
    planType: plan,
    maxDevices: maxDevicesOf(account, plan),
    // In sign-in order, so "Device 1 of 2" stays put.
    allowedDeviceIds: [...allowed].sort((a, b) => a.boundAt - b.boundAt).map((d) => d.deviceId),
    issuedAt: allowed.find((d) => d.deviceId === deviceId)?.boundAt ?? now,
    renewedAt: now,
    tierExpiresAt: plan === 'FREE' ? 0 : plan === 'MONTHLY' ? account.tierExpiresAt : now + LIFETIME_MS,
  };
  return { ...body, sig: signText(leasePayload(body)).toString('base64') };
}
