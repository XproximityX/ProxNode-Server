import express, { Request, Response } from 'express';
import {
  Account,
  Lease,
  allowedDevices,
  bindDevice,
  deviceKey,
  hashPin,
  hashRecoveryKey,
  leasePublicKey,
  newAccountId,
  newRecoveryKey,
  safeEqual,
  signLease,
  verifyPin,
  verifyRecoveryKey,
  maxDevicesOf,
} from './accounts';
import { escrowIsReleased, escrowKey, recordAck, revocationList } from './escrow';
import { BillingError, findUser, redeemVoucher } from './billing';
import { UserRecord, loadUsers, planOf, todayUTC, updateUsers } from './store';

const FAIL_LIMIT = 10;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
/** lastSeenAt only orders devices for eviction, so it need not be written on every poll. */
const SEEN_WRITE_MS = 10 * 60 * 1000;

const CALLSIGN = /^[a-zA-Z0-9_-]{3,20}$/;
const PIN = /^\d{4,6}$/;
const DEVICE_ID = /^[a-zA-Z0-9_-]{8,40}$/;

interface AuthDeps {
  openSession: (user: UserRecord, deviceId: string) => object;
  registrationSlot: (ip: string) => (() => void) | null;
}

class AuthError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

/** A 4-digit PIN and a 6-digit ID are guessable without a limit on wrong attempts. */
const failures = new Map<string, { count: number; since: number }>();

function checkAttempts(key: string) {
  const f = failures.get(key);
  if (f && Date.now() - f.since > FAIL_WINDOW_MS) failures.delete(key);
  else if (f && f.count >= FAIL_LIMIT) throw new AuthError(429, 'Too many wrong attempts. Try again in 15 minutes.');
}

function failed(key: string, message: string): never {
  const f = failures.get(key) ?? { count: 0, since: Date.now() };
  f.count++;
  failures.set(key, f);
  throw new AuthError(401, message);
}


export function uniqueAccountId(users: Map<string, UserRecord>): string {
  let id = newAccountId();
  while (findUser(users, id)) id = newAccountId();
  return id;
}

function readDevice(req: Request) {
  const deviceId = String(req.body?.deviceId ?? '');
  const label = String(req.body?.deviceLabel ?? '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 40);
  if (!DEVICE_ID.test(deviceId)) throw new AuthError(400, 'Invalid device id');
  return { deviceId, label };
}

function reply(deps: AuthDeps, user: UserRecord, deviceId: string, extra: object = {}) {
  const account = user.account!;
  return {
    ...deps.openSession(user, deviceId),
    accountId: account.accountId,
    lease: signLease(account, planOf(user), deviceId),
    deviceKey: deviceKey(account, deviceId),
    ...extra,
  };
}

function handle(fn: (req: Request) => object) {
  return (req: Request, res: Response) => {
    try {
      res.json(fn(req));
    } catch (err) {
      if (err instanceof AuthError) return res.status(err.status).json({ error: err.message, code: err.code });
      if (err instanceof BillingError) return res.status(err.status).json({ error: err.message });
      console.error('Auth request failed:', err);
      res.status(500).json({ error: 'Server error. Try again.' });
    }
  };
}

/** Fresh lease for the /rooms heartbeat; also notes that the device is still in use. */
export function heartbeatLease(user: UserRecord, deviceId: string): Lease | null {
  const account = user.account;
  const device = account?.boundDevices.find((d) => d.deviceId === deviceId);
  if (!account || !device) return null;
  const now = Date.now();
  if (now - device.lastSeenAt > SEEN_WRITE_MS) {
    device.lastSeenAt = now;
    try {
      updateUsers((users) => {
        const d = users.get(user.username.toLowerCase())?.account?.boundDevices.find((x) => x.deviceId === deviceId);
        if (d) d.lastSeenAt = now;
      });
    } catch (err) {
      console.error('Failed to record device activity:', err);
    }
  }
  return signLease(account, planOf(user), deviceId);
}

export function registerAuthRoutes(app: express.Express, deps: AuthDeps) {
  app.post('/auth/register', handle((req) => {
    const { deviceId, label } = readDevice(req);
    const callsign = String(req.body?.callsign ?? '').trim();
    const pin = String(req.body?.pin ?? '');
    if (callsign && (!CALLSIGN.test(callsign) || /^(proxy|relay|px)-/i.test(callsign))) {
      throw new AuthError(400, 'Callsign: 3-20 letters, digits, _ or - (not starting PX-, proxy- or relay-)');
    }
    if (!PIN.test(pin)) throw new AuthError(400, 'PIN must be 4-6 digits');
    const slot = deps.registrationSlot(req.ip ?? 'unknown');
    if (!slot) throw new AuthError(429, 'Too many sign-ups from this network. Try again in an hour.');

    const recoveryKey = newRecoveryKey();
    let created: UserRecord | undefined;
    updateUsers((users) => {
      // The callsign is the on-air identity (LiveKit and mesh), so it must be unique.
      if (callsign && findUser(users, callsign)) return;
      const accountId = uniqueAccountId(users);
      const account: Account = {
        accountId,
        callsign,
        pinHash: hashPin(pin),
        recoveryKeyHash: hashRecoveryKey(recoveryKey),
        planType: 'FREE',
        tierExpiresAt: 0,
        boundDevices: [],
      };
      bindDevice(account, 'FREE', deviceId, label);
      const username = callsign || accountId;
      created = { username, password: '', tier: 'free', wanUsedSec: 0, wanResetDate: todayUTC(), account };
      users.set(username.toLowerCase(), created);
    });
    if (!created) throw new AuthError(409, 'That callsign is already taken');
    slot();
    return reply(deps, created, deviceId, { recoveryKey });
  }));

  app.post('/auth/login', handle((req) => {
    const { deviceId, label } = readDevice(req);
    const id = String(req.body?.accountId ?? '').trim();
    const pin = String(req.body?.pin ?? '');
    if (!id || !pin) throw new AuthError(400, 'Account ID and PIN are required');

    const found = findUser(loadUsers(), id);
    const key = (found?.username ?? id).toLowerCase();
    checkAttempts(key);
    // For a users.txt account the password is the PIN.
    const ok = found && (found.password ? safeEqual(found.password, pin) : found.account && verifyPin(pin, found.account.pinHash));
    if (!ok) failed(key, 'Wrong account ID or PIN');
    failures.delete(key);

    let signedIn: UserRecord | undefined;
    updateUsers((users) => {
      const user = users.get(key);
      if (!user) return;
      const account: Account = user.account ?? {
        accountId: uniqueAccountId(users),
        callsign: user.username,
        pinHash: hashPin(pin),
        recoveryKeyHash: '',
        planType: planOf(user),
        tierExpiresAt: 0,
        boundDevices: [],
      };
      if (user.password && !verifyPin(user.password, account.pinHash)) account.pinHash = hashPin(user.password);
      user.account = account;
      account.planType = planOf(user);
      bindDevice(account, account.planType, deviceId, label);
      signedIn = user;
    });
    if (!signedIn) throw new AuthError(401, 'Wrong account ID or PIN');
    return reply(deps, signedIn, deviceId);
  }));

  app.post('/auth/recover', handle((req) => {
    const { deviceId, label } = readDevice(req);
    const id = String(req.body?.accountId ?? '').trim();
    const recoveryKey = String(req.body?.recoveryKey ?? '');
    const newPin = String(req.body?.newPin ?? '');
    if (!PIN.test(newPin)) throw new AuthError(400, 'New PIN must be 4-6 digits');

    const found = findUser(loadUsers(), id);
    const key = (found?.username ?? id).toLowerCase();
    checkAttempts(key);
    if (!found?.account?.recoveryKeyHash || !verifyRecoveryKey(recoveryKey, found.account.recoveryKeyHash)) {
      failed(key, 'Wrong account ID or recovery key');
    }
    failures.delete(key);

    let recovered: UserRecord | undefined;
    updateUsers((users) => {
      const user = users.get(key);
      if (!user?.account) return;
      user.account.pinHash = hashPin(newPin);
      bindDevice(user.account, planOf(user), deviceId, label);
      recovered = user;
    });
    if (!recovered) throw new AuthError(401, 'Wrong account ID or recovery key');
    return reply(deps, recovered, deviceId);
  }));

  app.get('/auth/public-key', (_req, res) => res.json({ alg: 'Ed25519', publicKey: leasePublicKey() }));

  app.get('/auth/revocations', handle(() => revocationList()));

  /** Unauthenticated on purpose: a nearby phone relays the receipt. It only feeds the admin's confirmation count. */
  app.post('/auth/revocation-ack', handle((req) => {
    const { deviceId } = readDevice(req);
    const hash = String(req.body?.accountHash ?? '');
    const ackedAt = Number(req.body?.ackedAt);
    if (!/^[0-9a-f]{8}$/.test(hash) || !Number.isFinite(ackedAt)) throw new AuthError(400, 'Invalid receipt');
    recordAck(hash, deviceId, ackedAt);
    return { ok: true };
  }));

  /** The T3 account's Perpetual Escrow Key, only for a device signed in to it. */
  app.post('/auth/escrow-key', handle((req) => {
    const { deviceId } = readDevice(req);
    const user = findUser(loadUsers(), String(req.body?.accountId ?? '').trim());
    const account = user?.account;
    if (!user || !account ||
        !allowedDevices(account, planOf(user)).some((d) => d.deviceId === deviceId) ||
        !safeEqual(String(req.body?.deviceKey ?? ''), deviceKey(account, deviceId))) {
      throw new AuthError(401, 'Sign in again', 'sign_in');
    }
    if (planOf(user) !== 'LIFETIME') throw new AuthError(403, 'Escrow keys need T3 LIFETIME');
    if (!escrowIsReleased(account)) return { released: false, holdUntil: account.escrowHoldUntil ?? 0 };
    return { released: true, escrowKey: escrowKey(account.accountId, maxDevicesOf(account, 'LIFETIME')) };
  }));

  /**
   * Upgrades the account the code is spent on. The lease holds the PIN hash, so it goes only to a request that
   * proves it comes from a device signed in to that account; the web form gets the plan and expiry alone.
   */
  app.post('/auth/redeem-voucher', handle((req) => {
    const id = String(req.body?.accountId ?? '').trim();
    const code = String(req.body?.code ?? '').trim();
    if (!id || !code) throw new AuthError(400, 'Account ID and voucher code are required');
    const key = `voucher|${req.ip ?? 'unknown'}`;
    checkAttempts(key);
    let user: UserRecord;
    try {
      user = redeemVoucher(id, code);
    } catch (err) {
      // Wrong codes and wrong IDs count against the address; an account that is already Lifetime does not.
      if (err instanceof BillingError && err.status !== 409) {
        const f = failures.get(key) ?? { count: 0, since: Date.now() };
        failures.set(key, { ...f, count: f.count + 1 });
      }
      throw err;
    }
    const account = user.account!;
    const plan = planOf(user);
    const deviceId = String(req.body?.deviceId ?? '');
    const proven =
      allowedDevices(account, plan).some((d) => d.deviceId === deviceId) &&
      safeEqual(String(req.body?.deviceKey ?? ''), deviceKey(account, deviceId));
    return {
      ok: true,
      accountId: account.accountId,
      planType: plan,
      tierExpiresAt: account.tierExpiresAt,
      ...(proven ? { lease: signLease(account, plan, deviceId) } : {}),
    };
  }));

  /** New session for a device that is still bound. Never binds, so it cannot push another device out. */
  app.post('/auth/refresh', handle((req) => {
    const { deviceId } = readDevice(req);
    const id = String(req.body?.accountId ?? '').trim();
    const given = String(req.body?.deviceKey ?? '');
    const user = findUser(loadUsers(), id);
    if (!user?.account) throw new AuthError(401, 'This account no longer exists', 'account_removed');
    if (!allowedDevices(user.account, planOf(user)).some((d) => d.deviceId === deviceId)) {
      throw new AuthError(401, 'Logged out: device limit reached', 'device_limit');
    }
    if (!safeEqual(given, deviceKey(user.account, deviceId))) {
      throw new AuthError(401, 'Sign in again', 'sign_in');
    }
    heartbeatLease(user, deviceId);
    return reply(deps, user, deviceId);
  }));
}
