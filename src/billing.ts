import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { MONTHLY_MS } from './accounts';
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
  if (planOf(user) === 'LIFETIME') throw new BillingError(409, 'This account already has Pro Lifetime');
  return user;
}

/** MONTHLY adds `monthlyMs` to whatever time is left; LIFETIME replaces it. */
export function applyPlan(id: string, plan: PaidPlan, monthlyMs = MONTHLY_MS): UserRecord {
  let updated: UserRecord | undefined;
  updateUsers((users) => {
    const user = upgradable(id, users);
    const account = user.account!;
    const left = planOf(user) === 'MONTHLY' ? account.tierExpiresAt : 0;
    user.tier = 'pro';
    account.planType = plan;
    account.tierExpiresAt = plan === 'MONTHLY' ? Math.max(Date.now(), left) + monthlyMs : 0;
    updated = user;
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
  return codes;
}

export const unusedVouchers = () =>
  Object.entries(readJson<Voucher>(VOUCHERS_PATH))
    .filter(([, v]) => !v.usedAt)
    .map(([code, v]) => ({ code, plan: v.plan, createdAt: v.createdAt }))
    .sort((a, b) => b.createdAt - a.createdAt);

/** Single use. Synchronous from check to write, so two requests cannot both spend one code. */
export function redeemVoucher(id: string, rawCode: string): UserRecord {
  const typed = rawCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const bare = typed.length === 11 ? typed.replace(/^VCH/, '') : typed;
  const all = readJson<Voucher>(VOUCHERS_PATH);
  const voucher = bare.length === 8 ? all[`VCH-${bare.slice(0, 4)}-${bare.slice(4)}`] : undefined;
  if (!voucher || voucher.usedAt) throw new BillingError(400, 'Invalid or already used voucher code');
  const { accountId } = upgradable(id).account!; // refuse before the code is spent
  voucher.usedAt = Date.now();
  voucher.usedBy = accountId;
  writeJson(VOUCHERS_PATH, all);
  try {
    return applyPlan(accountId, voucher.plan);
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
  at: number;
  /** False: money arrived but the plan could not be applied. Refund or fix by hand. */
  applied: boolean;
}

/** Applies a verified payment once, however often the provider reports it. */
export function applyPayment(paymentId: string, accountId: string, plan: PaidPlan): boolean {
  const all = readJson<Payment>(PAYMENTS_PATH);
  if (all[paymentId]) return all[paymentId].applied;
  let applied = true;
  try {
    applyPlan(accountId, plan);
  } catch (err) {
    if (!(err instanceof BillingError)) throw err; // transient: let the provider retry
    applied = false;
    console.error(`Payment ${paymentId} for ${accountId} (${plan}) not applied: ${err.message}`);
  }
  all[paymentId] = { accountId, plan, at: Date.now(), applied };
  writeJson(PAYMENTS_PATH, all);
  return applied;
}
