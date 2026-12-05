import express, { Request, Response, NextFunction } from 'express';
import fs from 'fs';
import path from 'path';
import { RoomServiceClient } from 'livekit-server-sdk';
import {
  FREE_WAN_SEC,
  RESERVED_MESSAGE,
  UserRecord,
  isReservedName,
  loadUsers,
  todayUTC,
  updateChannels,
  planOf,
  updateUsers,
  wanUsedToday,
} from './store';
import { Account, MAX_SEATS, MONTHLY_MS, PlanType, clampSeats, hashPin, maxDevicesOf } from './accounts';
import { escrowIsReleased, escrowKey, revokeAccount, revokedAccounts, unrevokeAccount } from './escrow';
import { uniqueAccountId } from './auth';
import { BillingError, applyPlan, createVouchers, isPaidPlan, revokeVoucher, unusedVouchers } from './billing';
import { auditUpgrade, readAudit } from './audit';
import {
  TreeError,
  addFolder,
  addSubChannel,
  adminView,
  clashesOnMesh,
  createServer,
  removeFolder,
  emptyRetentionHours,
  isUserServer,
  listServers,
  removeStored,
  removeSubChannel,
  setEmptyRetentionHours,
} from './servers';
import { forgetAccount } from './social';

const ADMIN_KEY_PATH = path.resolve(__dirname, '..', 'admin.key');
const getAdminKey = () =>
  (fs.existsSync(ADMIN_KEY_PATH) ? fs.readFileSync(ADMIN_KEY_PATH, 'utf8').trim() : '') ||
  'proxnode-admin-2026';

/** The only public page: no data, no controls. Management goes through /admin/api with x-admin-key. */
const statusPage = (uptimeSeconds: number) => {
  const days = Math.floor(uptimeSeconds / 86400);
  const hours = Math.floor(uptimeSeconds / 3600) % 24;
  const minutes = Math.floor(uptimeSeconds / 60) % 60;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta http-equiv="refresh" content="30"/>
<title>ProxNode Server</title>
<style>
body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#0D1117;color:#F0F6FC;font-family:system-ui,sans-serif}
h1{margin:0 0 16px;font-size:28px}
p{margin:4px;color:#8B949E;font-size:14px}
.on{color:#3FB950;font-weight:600;font-size:16px}
</style>
</head>
<body>
<h1>ProxNode Server</h1>
<p class="on">&#9679; Online</p>
<p>Uptime: ${days}d ${hours}h ${minutes}m</p>
<p>${new Date().toISOString()}</p>
</body>
</html>`;
};

interface AdminDeps {
  roomService: RoomServiceClient;
  activeSessions: Map<string, string>;
  channelPins: Map<string, string>;
  getRoomsSnapshot: () => Promise<unknown[]>;
  /** People in a room (key: lower-case name) at the last sync. */
  activeCount: (key: string) => number;
  takenNames: () => string[];
  /** Free-tier LiveKit presence not yet written to users.txt, in seconds (key: lower-case username). */
  wanPendingSec: (user: string) => number;
  /** Drops that unwritten presence, so a quota reset is not undone by the next flush. */
  clearWanPending: (user: string) => void;
}

const RANK: Record<PlanType, number> = { FREE: 0, MONTHLY: 1, LIFETIME: 2 };

/** A users.txt account that never signed in through /auth has no record to hold paid settings. */
function ensureAccount(users: Map<string, UserRecord>, user: UserRecord): Account {
  user.account ??= {
    accountId: uniqueAccountId(users),
    callsign: user.username,
    pinHash: hashPin(user.password),
    recoveryKeyHash: '',
    planType: planOf(user),
    tierExpiresAt: 0,
    boundDevices: [],
  };
  return user.account;
}

export function registerAdminRoutes(app: express.Express, deps: AdminDeps) {
  const startTime = Date.now();
  const auth = (req: Request, res: Response, next: NextFunction) =>
    String(req.headers['x-admin-key'] ?? '').trim() === getAdminKey()
      ? next()
      : res.status(401).json({ error: 'Invalid admin key' });

  app.get(['/', '/admin'], (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(statusPage(Math.floor((Date.now() - startTime) / 1000)));
  });
  app.get('/health', async (_req, res) => {
    const rooms = await deps.getRoomsSnapshot().catch(() => []);
    res.json({
      service: 'ProxNode Cloud Gateway',
      status: 'online',
      uptimeSeconds: Math.floor((Date.now() - startTime) / 1000),
      channels: rooms.length,
    });
  });

  const onlineUsers = () => new Set(Array.from(deps.activeSessions.values()).map((u) => u.toLowerCase()));
  const userView = (u: UserRecord, online: Set<string>) => {
    const key = u.username.toLowerCase();
    return {
      username: u.username,
      online: online.has(key),
      tier: u.tier,
      planType: planOf(u),
      accountId: u.account?.accountId ?? '',
      callsign: u.account?.callsign ?? '',
      devices: u.account?.boundDevices.length ?? 0,
      boundDevices: [...(u.account?.boundDevices ?? [])]
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
        .map(({ deviceId, label, lastSeenAt }) => ({ deviceId, label, lastSeenAt })),
      maxDevices: maxDevicesOf(u.account, planOf(u)),
      escrowReleased: planOf(u) === 'LIFETIME' && Boolean(u.account && escrowIsReleased(u.account)),
      escrowKey: planOf(u) === 'LIFETIME' && u.account && escrowIsReleased(u.account)
        ? escrowKey(u.account.accountId, maxDevicesOf(u.account, 'LIFETIME'))
        : '',
      tierExpiresAt: u.account?.tierExpiresAt ?? 0,
      wanUsedSec: Math.min(FREE_WAN_SEC, wanUsedToday(u) + (u.tier === 'free' ? deps.wanPendingSec(key) : 0)),
    };
  };

  app.get('/admin/api/state', auth, async (_req, res) => {
    const rooms = await deps.getRoomsSnapshot().catch(() => []);
    const online = onlineUsers();
    res.json({
      uptimeSeconds: Math.floor((Date.now() - startTime) / 1000),
      activeSessions: deps.activeSessions.size,
      freeWanMinutes: FREE_WAN_SEC / 60,
      users: Array.from(loadUsers().values()).map((u) => userView(u, online)),
      vouchers: unusedVouchers(),
      revoked: revokedAccounts(),
      rooms,
      servers: adminView(deps.activeCount),
      emptyRetentionHours: emptyRetentionHours(),
    });
  });

  app.get('/admin/api/config', auth, (_req, res) => res.json({ emptyRetentionHours: emptyRetentionHours() }));

  const treeFailure = (res: Response, err: unknown) => {
    if (err instanceof TreeError) return res.status(err.status).json({ error: err.message });
    console.error('Server tree change failed:', err);
    return res.status(500).json({ error: `Could not save the change: ${(err as Error).message}` });
  };

  app.post('/admin/api/config', auth, (req, res) => {
    try {
      return res.json({ ok: true, emptyRetentionHours: setEmptyRetentionHours(req.body?.emptyRetentionHours) });
    } catch (err) {
      return treeFailure(res, err);
    }
  });

  const closeRooms = (names: string[]) =>
    Promise.all(names.map((name) => {
      deps.channelPins.delete(name.toLowerCase());
      return deps.roomService.deleteRoom(name).catch(() => {});
    }));

  /** The whole tree with PINs and owners, and who is in each room. `/channels` is the same list. */
  app.get(['/admin/api/servers', '/admin/api/channels'], auth, async (_req, res) => {
    const rooms = await deps.getRoomsSnapshot().catch(() => []);
    res.json({ servers: adminView(deps.activeCount), rooms });
  });

  app.post('/admin/api/servers', auth, async (req, res) => {
    await deps.getRoomsSnapshot().catch(() => []);
    const wanted = String(req.body?.owner ?? '').trim();
    const owner = wanted ? loadUsers().get(wanted.toLowerCase())?.username : '';
    if (owner === undefined) return res.status(404).json({ error: `No user "${wanted}"` });
    try {
      const server = createServer(req.body ?? {}, owner, deps.takenNames(), true);
      return res.json({ ok: true, id: server.id });
    } catch (err) {
      return treeFailure(res, err);
    }
  });

  app.post('/admin/api/servers/:id/folders', auth, (req, res) => {
    try {
      addFolder(String(req.params.id), req.body?.name, req.body?.parentPath, '', null);
      return res.json({ ok: true });
    } catch (err) {
      return treeFailure(res, err);
    }
  });

  app.delete('/admin/api/servers/:id/folders/:folderId', auth, (req, res) => {
    try {
      removeFolder(String(req.params.id), String(req.params.folderId));
      return res.json({ ok: true });
    } catch (err) {
      return treeFailure(res, err);
    }
  });

  app.post('/admin/api/servers/:id/subchannels', auth, async (req, res) => {
    await deps.getRoomsSnapshot().catch(() => []);
    try {
      addSubChannel(String(req.params.id), req.body?.name, req.body?.folderPath, '', null, deps.takenNames());
      return res.json({ ok: true });
    } catch (err) {
      return treeFailure(res, err);
    }
  });

  app.delete('/admin/api/servers/:id', auth, async (req, res) => {
    const server = listServers().find((s) => s.id === String(req.params.id));
    if (!server) return res.status(404).json({ error: 'Not found' });
    if (server.isLandingHub) return res.status(400).json({ error: 'Regional Landing Servers are permanent' });
    try {
      let names = removeStored(server.name);
      if (server.permanent) {
        updateChannels((channels) => { channels.delete(server.name.toLowerCase()); });
        names = [...names, server.name];
      }
      await closeRooms(names);
      return res.json({ ok: true });
    } catch (err) {
      return treeFailure(res, err);
    }
  });

  app.delete('/admin/api/servers/:id/subchannels/:subId', auth, async (req, res) => {
    try {
      await closeRooms(removeSubChannel(String(req.params.id), String(req.params.subId)));
      return res.json({ ok: true });
    } catch (err) {
      return treeFailure(res, err);
    }
  });

  app.get('/admin/api/users', auth, (_req, res) => {
    const online = onlineUsers();
    res.json({ users: Array.from(loadUsers().values()).map((u) => userView(u, online)) });
  });

  app.get('/admin/api/audit', auth, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json({ entries: readAudit() });
    } catch (err) {
      console.error('Failed to read audit.log:', err);
      res.status(500).json({ error: 'Could not read audit.log' });
    }
  });

  app.post('/admin/api/users', auth, (req, res) => {
    const u = String(req.body?.username ?? '').trim();
    const p = String(req.body?.password ?? '').trim();
    // users.txt is one 'user:pass:...' record per line.
    if (!u || !p || /^#|:/.test(u) || /[\x00-\x1f\x7f]/.test(u + p)) return res.status(400).json({ error: 'Invalid user/pass' });
    updateUsers((users) => {
      const old = users.get(u.toLowerCase());
      // A PX account has no password: saving one resets its PIN.
      if (old?.account && !old.password) {
        old.account.pinHash = hashPin(p);
        return;
      }
      users.set(u.toLowerCase(), {
        username: u,
        password: p,
        account: old?.account,
        tier: old?.tier ?? 'pro',
        wanUsedSec: old?.wanUsedSec ?? 0,
        wanResetDate: old?.wanResetDate ?? todayUTC(),
      });
    });
    res.json({ ok: true });
  });

  /**
   * Sets { planType }; without one, cycles T1 FREE -> T2 PRO (MONTHLY, 35 days) -> T3 LIFETIME -> T1 FREE.
   * A downgrade puts the account on the signed revocation list.
   * Takes effect on the user's next request: every check reads users.txt.
   */
  app.post('/admin/api/users/:u/tier', auth, (req, res) => {
    const wanted: unknown = req.body?.planType;
    if (wanted !== undefined && wanted !== 'FREE' && wanted !== 'MONTHLY' && wanted !== 'LIFETIME') {
      return res.status(400).json({ error: 'Choose T1 FREE, T2 PRO or T3 LIFETIME' });
    }
    let updated: UserRecord | null = null;
    let previous = 'FREE' as PlanType;
    let devices: string[] = [];
    updateUsers((users) => {
      const user = users.get(String(req.params.u ?? '').toLowerCase());
      if (!user) return;
      const plan = planOf(user);
      const next: PlanType = wanted ?? (plan === 'FREE' ? 'MONTHLY' : plan === 'MONTHLY' ? 'LIFETIME' : 'FREE');
      previous = plan;
      devices = user.account?.boundDevices.map((d) => d.deviceId) ?? [];
      // Before the tier changes: a record created here must remember the old plan.
      if (next === 'MONTHLY' || next !== plan) ensureAccount(users, user);
      user.tier = next === 'FREE' ? 'free' : 'pro';
      if (user.account) {
        user.account.planType = next;
        user.account.tierExpiresAt = next === 'MONTHLY' ? Date.now() + MONTHLY_MS : 0;
        if (next === 'FREE') user.account.seats = 1;
        // An admin grant of T3 releases the key at once; choosing the current plan again changes nothing.
        if (next !== plan) {
          user.account.escrowReleased = next === 'LIFETIME';
          user.account.escrowHoldUntil = 0;
        }
      }
      updated = { ...user };
    });
    const u = updated as UserRecord | null;
    if (u?.account) {
      const next = planOf(u);
      auditUpgrade({
        accountId: u.account.accountId,
        callsign: u.account.callsign || u.username,
        previous,
        next,
        source: 'admin',
        seats: maxDevicesOf(u.account, next),
      });
      if (RANK[next] < RANK[previous]) revokeAccount(u.account.accountId, devices);
      else if (next === 'LIFETIME') unrevokeAccount(u.account.accountId);
    }
    return u
      ? res.json({ ok: true, tier: u.tier, user: userView(u, onlineUsers()) })
      : res.status(404).json({ error: 'Not found' });
  });

  /** Today's WAN use back to 0, i.e. the full free allowance (30 minutes) left. */
  app.post('/admin/api/users/:u/wan-reset', auth, (req, res) => {
    const key = String(req.params.u ?? '').toLowerCase();
    let updated: UserRecord | null = null;
    updateUsers((users) => {
      const user = users.get(key);
      if (!user) return;
      user.wanUsedSec = 0;
      user.wanResetDate = todayUTC();
      updated = { ...user };
    });
    const u = updated as UserRecord | null;
    if (!u) return res.status(404).json({ error: 'Not found' });
    deps.clearWanPending(key);
    return res.json({ ok: true, wanRemainingSec: FREE_WAN_SEC, user: userView(u, onlineUsers()) });
  });

  const planAction = (action: string, run: (username: string) => UserRecord) =>
    app.post(`/admin/api/users/:u/${action}`, auth, (req, res) => {
      try {
        return res.json({ ok: true, user: userView(run(String(req.params.u ?? '')), onlineUsers()) });
      } catch (err) {
        if (err instanceof BillingError) return res.status(err.status).json({ error: err.message });
        return res.status(500).json({ error: (err as Error).message });
      }
    });

  planAction('extend', (name) => applyPlan(name, 'MONTHLY', { source: 'admin', monthlyMs: 30 * 24 * 60 * 60 * 1000 }));
  planAction('lifetime', (name) => applyPlan(name, 'LIFETIME', { source: 'admin' }));
  /** Every bound device is signed out at its next poll and may sign in again. */
  planAction('clear-devices', (name) => {
    let cleared: UserRecord | undefined;
    updateUsers((users) => {
      const user = users.get(name.toLowerCase());
      if (!user?.account) return;
      user.account.boundDevices = [];
      cleared = user;
    });
    if (!cleared) throw new BillingError(404, 'Not found');
    return cleared;
  });

  app.post('/admin/api/users/:u/seats', auth, (req, res) => {
    const seats = Number(req.body?.seats);
    if (!Number.isInteger(seats) || seats < 1 || seats > MAX_SEATS) return res.status(400).json({ error: 'Seats must be 1-8' });
    let updated: UserRecord | null = null;
    let free = false;
    updateUsers((users) => {
      const user = users.get(String(req.params.u ?? '').toLowerCase());
      if (!user) return;
      free = planOf(user) === 'FREE';
      if (!free) ensureAccount(users, user).seats = clampSeats(seats);
      updated = { ...user };
    });
    const u = updated as UserRecord | null;
    if (!u) return res.status(404).json({ error: 'Not found' });
    if (free) return res.status(409).json({ error: 'T1 FREE is always 1 device' });
    return res.json({ ok: true, user: userView(u, onlineUsers()) });
  });

  planAction('approve-escrow', (name) => {
    let approved: UserRecord | undefined;
    updateUsers((users) => {
      const user = users.get(name.toLowerCase());
      if (!user || planOf(user) !== 'LIFETIME') return;
      const account = ensureAccount(users, user);
      account.escrowReleased = true;
      account.escrowHoldUntil = 0;
      approved = user;
    });
    if (!approved) throw new BillingError(409, 'Only a T3 LIFETIME account has an escrow key');
    return approved;
  });

  app.delete('/admin/api/revocations/:id', auth, (req, res) =>
    unrevokeAccount(String(req.params.id ?? '')) ? res.json({ ok: true }) : res.status(404).json({ error: 'Not listed' }));

  app.post('/admin/api/vouchers', auth, (req, res) => {
    const plan = req.body?.plan;
    const count = Number(req.body?.count ?? 1);
    if (!isPaidPlan(plan) || !Number.isInteger(count) || count < 1 || count > 50) {
      return res.status(400).json({ error: 'Choose T2 PRO or T3 LIFETIME and 1-50 codes' });
    }
    return res.json({ ok: true, codes: createVouchers(plan, count) });
  });

  const revokeCode = (req: Request, res: Response) => {
    try {
      revokeVoucher(String(req.params.code ?? ''));
      return res.json({ ok: true });
    } catch (err) {
      if (err instanceof BillingError) return res.status(err.status).json({ error: err.message });
      console.error('Failed to revoke a voucher:', err);
      return res.status(500).json({ error: 'Could not revoke the voucher' });
    }
  };
  app.delete('/admin/api/vouchers/:code', auth, revokeCode);
  app.post('/admin/api/vouchers/:code/revoke', auth, revokeCode);

  app.delete('/admin/api/users/:u', auth, (req, res) => {
    const t = String(req.params.u ?? '').toLowerCase();
    let removed: UserRecord | undefined;
    updateUsers((users) => {
      removed = users.get(t);
      if (removed) forgetAccount(users, removed);
      users.delete(t);
    });
    const gone = removed as UserRecord | undefined;
    if (!gone) return res.status(404).json({ error: 'Not found' });
    if (gone.account && planOf(gone) !== 'FREE') {
      revokeAccount(gone.account.accountId, gone.account.boundDevices.map((d) => d.deviceId));
    }
    for (const [tok, u] of deps.activeSessions.entries()) {
      if (u.toLowerCase() === t) deps.activeSessions.delete(tok);
    }
    res.json({ ok: true });
  });

  app.post('/admin/api/channels', auth, (req, res) => {
    const name = String(req.body?.name ?? '').trim();
    const pin = String(req.body?.pin ?? '').trim();
    if (!name || /^#|:/.test(name) || /:/.test(pin) || /[\x00-\x1f\x7f]/.test(name + pin)) {
      return res.status(400).json({ error: 'Invalid channel' });
    }
    const key = name.toLowerCase();
    if (isReservedName(name)) return res.status(400).json({ error: RESERVED_MESSAGE });
    if (name.includes('·')) return res.status(400).json({ error: 'Invalid channel' });
    if (isUserServer(name)) return res.status(409).json({ error: 'A user server already has that name' });
    const others = deps.takenNames().filter((n) => n.toLowerCase() !== key);
    if (name.includes(' / ') || clashesOnMesh(name, others)) {
      return res.status(409).json({ error: 'That name collides with an existing channel' });
    }
    updateChannels((channels) => {
      channels.set(key, { name, pin, owner: channels.get(key)?.owner ?? '' });
    });
    pin ? deps.channelPins.set(key, pin) : deps.channelPins.delete(key);
    res.json({ ok: true });
  });

  app.delete('/admin/api/channels/:name', auth, async (req, res) => {
    const t = String(req.params.name ?? '').toLowerCase();
    let roomName = req.params.name;
    updateChannels((channels) => {
      roomName = channels.get(t)?.name ?? roomName;
      channels.delete(t);
    });
    await closeRooms([String(roomName), ...removeStored(t)]);
    res.json({ ok: true });
  });

  app.post('/admin/api/rooms/:name/close', auth, async (req, res) => {
    await deps.roomService.deleteRoom(String(req.params.name ?? '')).catch(() => {});
    res.json({ ok: true });
  });
}
