import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { MONTHLY_MS, clampSeats, maxDevicesOf } from './accounts';
import { UpgradeSource, auditUpgrade, auditVouchers } from './audit';
import { ESCROW_HOLD_MS, unrevokeAccount } from './escrow';
import type { PlanType } from './accounts';
import { UserRecord, atomicWrite, loadUsers, planOf, updateUsers } from './store';

export type PaidPlan = 'MONTHLY' | 'LIFETIME';
export const isPaidPlan = (value: unknown): value is PaidPlan => value === 'MONTHLY' || value === 'LIFETIME';

export class BillingError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** By PX-XXXXXX, or by username so that users.txt accounts can sign in. */
export function findUser(users: Map<string, UserRecord>, id: string): UserRecord | undefined {
  const wanted = id.trim().toLowerCase();
  return users.get(wanted) ?? Array.from(users.values()).find((u) => u.account?.accountId.toLowerCase() === wanted);
}

/** The account that may buy or redeem a plan; throws if there is nothing to gain. */
export function upgradable(id: string, users = loadUsers()): UserRecord {
  const user = findUser(users, id);
  if (!user?.account) throw new BillingError(404, 'No account with that ID');
  if (planOf(user) === 'LIFETIME') throw new BillingError(409, 'This account already has T3 LIFETIME');
  return user;
}

interface PlanOptions {
  /** Who asked, for the audit log. */
  source: UpgradeSource;
  monthlyMs?: number;
  /** Absent = keep the account's seats. */
  seats?: number;
  /** Card payment: hold the Perpetual Escrow Key against a chargeback. */
  escrowHeld?: boolean;
}

/** MONTHLY adds `monthlyMs` to whatever time is left; LIFETIME replaces it. */
export function applyPlan(id: string, plan: PaidPlan, { source, monthlyMs = MONTHLY_MS, seats, escrowHeld }: PlanOptions): UserRecord {
  let updated: UserRecord | undefined;
  let previous: PlanType = 'FREE';
  updateUsers((users) => {
    const user = upgradable(id, users);
    const account = user.account!;
    previous = planOf(user);
    const left = planOf(user) === 'MONTHLY' ? account.tierExpiresAt : 0;
    user.tier = 'pro';
    account.planType = plan;
    account.tierExpiresAt = plan === 'MONTHLY' ? Math.max(Date.now(), left) + monthlyMs : 0;
    if (seats !== undefined) account.seats = clampSeats(seats);
    account.escrowReleased = plan === 'LIFETIME' && !escrowHeld;
    account.escrowHoldUntil = plan === 'LIFETIME' && escrowHeld ? Date.now() + ESCROW_HOLD_MS : 0;
    updated = user;
  });
  // A restored T3 must not stay on the revocation list.
  if (plan === 'LIFETIME') unrevokeAccount(updated!.account!.accountId);
  const { accountId, callsign } = updated!.account!;
  auditUpgrade({
    accountId,
    callsign: callsign || updated!.username,
    previous,
    next: plan,
    source,
    seats: maxDevicesOf(updated!.account, plan),
  });
  return updated!;
}

// ───────────── Vouchers ─────────────

export interface Voucher {
  plan: PaidPlan;
  createdAt: number;
  usedAt?: number;
  usedBy?: string;
}

const VOUCHERS_PATH = path.resolve(__dirname, '..', 'vouchers.json');
const PAYMENTS_PATH = path.resolve(__dirname, '..', 'payments.json');
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I

/** Missing file = empty. Any other error throws, so a write can never wipe a file it failed to read. */
function readJson<T>(file: string): Record<string, T> {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return {};
  }
}

const writeJson = (file: string, data: object) => atomicWrite(file, JSON.stringify(data, null, 2) + '\n');

const group = () => Array.from({ length: 4 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');

export function createVouchers(plan: PaidPlan, count: number): string[] {
  const all = readJson<Voucher>(VOUCHERS_PATH);
  const codes: string[] = [];
  while (codes.length < count) {
    const code = `VCH-${group()}-${group()}`;
    if (all[code]) continue;
    all[code] = { plan, createdAt: Date.now() };
    codes.push(code);
  }
  writeJson(VOUCHERS_PATH, all);
  auditVouchers('VOUCHER_CREATED', plan, codes);
  return codes;
}

export const unusedVouchers = () =>
  Object.entries(readJson<Voucher>(VOUCHERS_PATH))
    .filter(([, v]) => !v.usedAt)
    .map(([code, v]) => ({ code, plan: v.plan, createdAt: v.createdAt }))
    .sort((a, b) => b.createdAt - a.createdAt);

/** The stored form of a code however it was typed, or '' if it cannot be one. */
function canonicalCode(rawCode: string): string {
  const typed = rawCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const bare = typed.length === 11 ? typed.replace(/^VCH/, '') : typed;
  return bare.length === 8 ? `VCH-${bare.slice(0, 4)}-${bare.slice(4)}` : '';
}

/** Deletes an unused code. Synchronous like redeemVoucher, so a code is either spent or revoked, never both. */
export function revokeVoucher(rawCode: string) {
  const code = canonicalCode(rawCode);
  const all = readJson<Voucher>(VOUCHERS_PATH);
  const voucher = all[code];
  if (!voucher) throw new BillingError(404, 'No such voucher code');
  if (voucher.usedAt) throw new BillingError(409, `Already redeemed by ${voucher.usedBy}: change that account's tier instead`);
  delete all[code];
  writeJson(VOUCHERS_PATH, all);
  auditVouchers('VOUCHER_REVOKED', voucher.plan, [code]);
}

/** Single use. Synchronous from check to write, so two requests cannot both spend one code. */
export function redeemVoucher(id: string, rawCode: string): UserRecord {
  const all = readJson<Voucher>(VOUCHERS_PATH);
  const voucher = all[canonicalCode(rawCode)];
  if (!voucher || voucher.usedAt) throw new BillingError(400, 'Invalid or already used voucher code');
  const { accountId } = upgradable(id).account!; // refuse before the code is spent
  voucher.usedAt = Date.now();
  voucher.usedBy = accountId;
  writeJson(VOUCHERS_PATH, all);
  try {
    // A T3 code is worth one seat; it must not carry over seats paid for by the month.
    return applyPlan(accountId, voucher.plan, { source: 'voucher', ...(voucher.plan === 'LIFETIME' ? { seats: 1 } : {}) });
  } catch (err) {
    delete voucher.usedAt;
    delete voucher.usedBy;
    writeJson(VOUCHERS_PATH, all);
    throw err;
  }
}

// ───────────── Payments ─────────────

interface Payment {
  accountId: string;
  plan: PaidPlan;
  seats?: number;
  at: number;
  /** False: money arrived but the plan could not be applied. Refund or fix by hand. */
  applied: boolean;
}

/** Applies a verified payment once, however often the provider reports it. */
export function applyPayment(paymentId: string, accountId: string, plan: PaidPlan, seats: number, escrowHeld: boolean): boolean {
  const all = readJson<Payment>(PAYMENTS_PATH);
  if (all[paymentId]) return all[paymentId].applied;
  let applied = true;
  try {
    applyPlan(accountId, plan, { source: paymentId.startsWith('btcpay:') ? 'btcpay' : 'paypal', seats, escrowHeld });
  } catch (err) {
    if (!(err instanceof BillingError)) throw err; // transient: let the provider retry
    applied = false;
    console.error(`Payment ${paymentId} for ${accountId} (${plan}) not applied: ${err.message}`);
  }
  all[paymentId] = { accountId, plan, seats, at: Date.now(), applied };
  writeJson(PAYMENTS_PATH, all);
  return applied;
}
