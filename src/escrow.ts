import fs from 'fs';
import path from 'path';
import { Account, signText } from './accounts';
import { atomicWrite } from './store';

/**
 * Perpetual Escrow Keys and the signed revocation list. Both are signed with lease.ed25519.pem, so installed apps
 * check them offline against the public key they were built with.
 */

export const ESCROW_HOLD_MS = 14 * 24 * 60 * 60 * 1000;

/** `PX-PERP:<accountId>:<maxDevices>:<sig>`; the signature covers everything before the last colon. */
export function escrowKey(accountId: string, maxDevices: number): string {
  const body = `PX-PERP:${accountId}:${maxDevices}`;
  return `${body}:${signText(body).toString('base64url')}`;
}

/** Released at once, by an admin, or once the card clearing period has passed without a downgrade. */
export const escrowIsReleased = (a: Account) =>
  a.escrowReleased === true || Boolean(a.escrowHoldUntil && Date.now() >= a.escrowHoldUntil);

// ───────────── Revocations ─────────────

export interface RevokedAccount {
  accountId: string;
  accountHash: string;
  revokedAt: number;
  /** Devices bound when the account was revoked: part of the "Y" in "Reset Confirmed (X/Y devices)". */
  deviceIds: string[];
  ackedDevices: { deviceId: string; ackedAt: number }[];
}

interface RevocationFile {
  /** Time of the last change to the list; only ever grows, so devices can tell which list is newer. */
  version: number;
  revokedAccounts: RevokedAccount[];
}

const PATH = path.resolve(__dirname, '..', 'revocations.json');
const MAX_ACKS = 32;

/** 32-bit FNV-1a of the account ID. Must match accountTag in Client src/mesh/pinTag.ts. */
export function accountHash(accountId: string): string {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(accountId.trim().toUpperCase(), 'utf8')) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

function read(): RevocationFile {
  try {
    return JSON.parse(fs.readFileSync(PATH, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return { version: 0, revokedAccounts: [] };
  }
}

const write = (data: RevocationFile) => atomicWrite(PATH, JSON.stringify(data, null, 2) + '\n');
const nextVersion = (version: number) => Math.max(Date.now(), version + 1);

export function revokeAccount(accountId: string, deviceIds: string[]) {
  const data = read();
  const old = data.revokedAccounts.find((r) => r.accountId === accountId);
  data.version = nextVersion(data.version);
  data.revokedAccounts = [
    ...data.revokedAccounts.filter((r) => r !== old),
    {
      accountId,
      accountHash: accountHash(accountId),
      revokedAt: data.version,
      deviceIds: Array.from(new Set([...(old?.deviceIds ?? []), ...deviceIds])),
      ackedDevices: [],
    },
  ];
  write(data);
}

/** False if the account was not listed. */
export function unrevokeAccount(accountId: string): boolean {
  const data = read();
  const kept = data.revokedAccounts.filter((r) => r.accountId !== accountId);
  if (kept.length === data.revokedAccounts.length) return false;
  write({ version: nextVersion(data.version), revokedAccounts: kept });
  return true;
}

/** A receipt does not change the list itself, so the version stays. */
export function recordAck(hash: string, deviceId: string, ackedAt: number) {
  const data = read();
  let changed = false;
  for (const r of data.revokedAccounts) {
    if (r.accountHash !== hash || r.ackedDevices.length >= MAX_ACKS) continue;
    if (r.ackedDevices.some((d) => d.deviceId === deviceId)) continue;
    r.ackedDevices.push({ deviceId, ackedAt });
    changed = true;
  }
  if (changed) write(data);
}

export const revokedAccounts = () =>
  read().revokedAccounts.map((r) => ({
    ...r,
    confirmed: r.ackedDevices.length,
    total: new Set([...r.deviceIds, ...r.ackedDevices.map((d) => d.deviceId)]).size,
  }));

let signed: { version: number; revokedHashes: string[]; signature: string } | null = null;

/** The signed text must match crlPayload in Client src/services/revocation.ts. */
export function revocationList() {
  const { version, revokedAccounts: list } = read();
  if (signed?.version === version) return signed;
  const revokedHashes = Array.from(new Set(list.map((r) => r.accountHash))).sort();
  const signature = signText(JSON.stringify(['crl-v1', version, revokedHashes])).toString('base64');
  signed = { version, revokedHashes, signature };
  return signed;
}
