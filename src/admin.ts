import express, { Request, Response, NextFunction } from 'express';
import fs from 'fs';
import path from 'path';
import { RoomServiceClient } from 'livekit-server-sdk';
import {
  FREE_WAN_SEC,
  UserRecord,
  isFreeChannel,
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
import { BillingError, applyPlan, createVouchers, isPaidPlan, unusedVouchers } from './billing';

const ADMIN_KEY_PATH = path.resolve(__dirname, '..', 'admin.key');
const getAdminKey = () =>
  (fs.existsSync(ADMIN_KEY_PATH) ? fs.readFileSync(ADMIN_KEY_PATH, 'utf8').trim() : '') ||
  'proxnode-admin-2026';

export const ADMIN_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>ProxNode Admin</title>
<style>
*{box-sizing:border-box;font-family:system-ui,sans-serif}
body{background:#000;color:#fff;max-width:900px;margin:auto;padding:20px}
.card{background:#111;border:1px solid #27272a;border-radius:12px;padding:16px;margin-bottom:16px}
.row{display:flex;gap:8px;margin-bottom:10px}
input{background:#18181b;border:1px solid #3f3f46;color:#fff;padding:8px;border-radius:8px;width:100%}
button{background:#2563eb;color:#fff;border:0;border-radius:8px;padding:8px 14px;font-weight:600;cursor:pointer}
.del{background:#dc2626;padding:4px 10px;font-size:12px}
.tiers{display:flex}
.tier{padding:4px 10px;font-size:12px;border-radius:0;background:#18181b;color:#a1a1aa;border:1px solid #3f3f46}
.tier:first-child{border-radius:8px 0 0 8px}
.tier:last-child{border-radius:0 8px 8px 0}
.tier.on{color:#fff;opacity:1;cursor:default}
.tier.on.free{background:#52525b}
.tier.on.pro{background:#16a34a}
.tier.on.monthly{background:#0d9488}
.seats{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:#a1a1aa}
.key{font-family:monospace;font-size:11px;word-break:break-all;user-select:all;color:#a1a1aa}
.quota{background:#b45309;padding:4px 10px;font-size:12px}
button:disabled{opacity:.5;cursor:wait}
.acts{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}
.small{padding:4px 10px;font-size:12px;background:#27272a}
select{background:#18181b;border:1px solid #3f3f46;color:#fff;padding:8px;border-radius:8px}
#codes{white-space:pre-wrap;font-family:monospace;font-size:14px;user-select:all}
.meta{color:#a1a1aa;font-size:12px}
#msg{color:#f87171;font-size:13px;min-height:16px}
.item{display:flex;gap:8px;flex-wrap:wrap;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid #222}
</style>
</head>
<body>
<div id="login" class="card" style="max-width:380px;margin:60px auto">
  <h2>ProxNode Server Manager</h2>
  <div class="row">
    <input id="k" type="password" placeholder="Admin key"/>
    <button id="unlockBtn">Unlock</button>
  </div>
  <div id="err" style="color:#f87171;font-size:13px"></div>
</div>
<div id="ui" style="display:none">
  <div style="display:flex;justify-content:space-between;align-items:center">
    <h2>ProxNode Gateway</h2>
    <button id="lockBtn">Lock</button>
  </div>
  <p id="st" style="color:#a1a1aa"></p>
  <div class="card">
    <h3>Channels</h3>
    <div class="row">
      <input id="cn" placeholder="Channel name"/>
      <input id="cp" placeholder="PIN (opt)" style="max-width:110px"/>
      <button id="addCBtn">Add</button>
    </div>
    <div id="cl"></div>
  </div>
  <div class="card">
    <h3>Generate Voucher</h3>
    <div class="row">
      <select id="vp"><option value="MONTHLY">T2 PRO</option><option value="LIFETIME">T3 LIFETIME</option></select>
      <input id="vn" type="number" min="1" max="50" value="1" style="max-width:90px"/>
      <button id="vBtn">Generate</button>
    </div>
    <div id="codes"></div>
    <p class="meta" id="vc"></p>
  </div>
  <div class="card">
    <h3>Users</h3>
    <div class="row">
      <input id="un" placeholder="Username"/>
      <input id="up" placeholder="Password"/>
      <button id="addUBtn">Save</button>
    </div>
    <div id="msg"></div>
    <div id="ul"></div>
  </div>
  <div class="card">
    <h3>Revoked Accounts</h3>
    <div id="rl"></div>
  </div>
</div>
<script>
(function () {
  var adminKey = localStorage.getItem('pk') || '';

  function esc(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function api(path, opts) {
    return fetch(path, Object.assign(
      { headers: { 'Content-Type': 'application/json', 'x-admin-key': adminKey } },
      opts || {}
    )).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) throw new Error(d.error || r.statusText);
        return d;
      });
    });
  }

  function load() {
    return api('/admin/api/state').then(function (s) {
      document.getElementById('st').textContent =
        'Uptime: ' + Math.floor(s.uptimeSeconds / 60) + 'm | Active Sessions: ' + s.activeSessions;

      document.getElementById('cl').innerHTML = s.rooms.map(function (r) {
        return '<div class="item"><div><b>' + esc(r.name) + '</b> (' + r.numParticipants + ') ' +
          (r.permanent ? '[PERM]' : '') + '</div><div>' +
          '<button data-action="reset" data-name="' + esc(r.name) + '">Reset</button> ' +
          (r.permanent && !/^(alpha|bravo)$/i.test(r.name) ? '<button class="del" data-action="delchan" data-name="' + esc(r.name) + '">Del</button>' : '') +
          '</div></div>';
      }).join('');

      freeWanMinutes = s.freeWanMinutes;
      document.getElementById('vc').textContent = 'Unused codes: ' + s.vouchers.length +
        s.vouchers.slice(0, 10).map(function (v) { return ' | ' + v.code + ' ' + labels[v.plan]; }).join('');
      document.getElementById('rl').innerHTML = s.revoked.map(function (r) {
        return '<div class="item"><div><b>' + esc(r.accountId) + '</b> <span class="meta">' + esc(r.accountHash) + ' · ' +
          new Date(r.revokedAt).toISOString().slice(0, 10) + ' · Reset Confirmed (' + r.confirmed + '/' + r.total + ' devices)</span></div>' +
          '<button class="del" data-id="' + esc(r.accountId) + '">Remove from List</button></div>';
      }).join('') || '<p class="meta">None</p>';
      // A click in flight keeps its row as it is: the 5 s refresh must not re-enable a pending button.
      if (busy) return;
      document.getElementById('ul').innerHTML = s.users.map(userRow).join('');
    });
  }

  var freeWanMinutes = 30;
  var busy = 0;
  var labels = { FREE: 'T1 FREE', MONTHLY: 'T2 PRO', LIFETIME: 'T3 LIFETIME' };
  var cls = { FREE: 'free', MONTHLY: 'monthly', LIFETIME: 'pro' };

  function userRow(u) {
    var isFree = u.tier === 'free';
    var used = Math.floor(u.wanUsedSec / 60);
    var name = esc(u.username);
    var tiers = Object.keys(labels).map(function (plan) {
      var on = plan === u.planType;
      return '<button class="tier ' + (on ? 'on ' + cls[plan] + '" data-off="1" disabled aria-pressed="true"' : '" aria-pressed="false"') +
        ' data-action="tier" data-plan="' + plan + '" data-name="' + name + '">' + labels[plan] + '</button>';
    }).join('');
    return '<div class="item" data-user="' + name + '"><div><b>' + name + '</b> ' +
      (u.online ? '[ONLINE] ' : '') +
      '<span class="meta">' +
      (u.accountId ? esc(u.accountId) : 'no account ID') + ' · ' + labels[u.planType] + ' · ' +
      (u.accountId ? u.devices + '/' + u.maxDevices + ' devices · ' : '') +
      (u.planType === 'MONTHLY' ? 'expires ' + new Date(u.tierExpiresAt).toISOString().slice(0, 10) + ' · ' : '') +
      (u.planType === 'LIFETIME' ? 'no expiry · escrow ' + (u.escrowReleased ? 'released' : 'HELD') + ' · ' : '') +
      (isFree
        ? 'WAN ' + used + 'm / ' + freeWanMinutes + 'm (' + Math.max(0, freeWanMinutes - used) + 'm left)'
        : 'WAN unlimited' + (used ? ' (' + used + 'm used today)' : '')) +
      '</span>' + (u.escrowKey ? '<details><summary class="meta">Perpetual Escrow Key</summary><div class="key">' + esc(u.escrowKey) + '</div></details>' : '') +
      '</div><div class="acts">' +
      '<span class="seats">Seats (1–8) ' +
      '<button class="small" data-action="seats" data-seats="' + (u.maxDevices - 1) + '" data-name="' + name + '"' + (isFree || u.maxDevices <= 1 ? ' data-off="1" disabled' : '') + '>-</button>' +
      '<b>' + u.maxDevices + '</b>' +
      '<button class="small" data-action="seats" data-seats="' + (u.maxDevices + 1) + '" data-name="' + name + '"' + (isFree || u.maxDevices >= 8 ? ' data-off="1" disabled' : '') + '>+</button></span>' +
      (u.planType === 'LIFETIME' && !u.escrowReleased ? '<button class="small" data-action="escrow" data-name="' + name + '">Approve Escrow Key</button>' : '') +
      '<span class="tiers">' + tiers + '</span>' +
      '<button class="quota" title="Set WAN use for today back to 0 (' + freeWanMinutes + ' minutes left)" ' +
      'data-action="quota" data-name="' + name + '">Reset ' + freeWanMinutes + 'm</button>' +
      (u.accountId
        ? '<button class="small" data-action="extend" data-name="' + name + '"' + (u.planType === 'LIFETIME' ? ' data-off="1" disabled' : '') + '>+30d</button>' +
          '<button class="small" data-action="lifetime" data-name="' + name + '"' + (u.planType === 'LIFETIME' ? ' data-off="1" disabled' : '') + '>Set T3</button>' +
          '<button class="small" data-action="cleardev" data-name="' + name + '">Clear Devices</button>'
        : '') +
      '<button class="del" data-action="deluser" data-name="' + name + '">Remove</button></div></div>';
  }

  /** Disables the row while the request runs, swaps in the row the server returns, then refreshes everything. */
  function userAction(btn, path, method, confirmText, body) {
    if (confirmText && !confirm(confirmText)) return;
    var row = btn.closest('.item');
    var buttons = row ? row.querySelectorAll('button') : [btn];
    Array.prototype.forEach.call(buttons, function (b) { b.disabled = true; });
    document.getElementById('msg').textContent = '';
    busy++;
    api(path, { method: method, body: body && JSON.stringify(body) }).then(function (d) {
      if (d && d.user && row) row.outerHTML = userRow(d.user);
    }).catch(function (e) {
      document.getElementById('msg').textContent = e.message || 'Request failed';
      Array.prototype.forEach.call(buttons, function (b) { b.disabled = !!b.dataset.off; });
    }).then(function () {
      busy--;
      return load();
    }).catch(function () {});
  }

  function unlock() {
    adminKey = document.getElementById('k').value.trim();
    document.getElementById('err').textContent = '';
    load().then(function () {
      localStorage.setItem('pk', adminKey);
      document.getElementById('login').style.display = 'none';
      document.getElementById('ui').style.display = '';
    }).catch(function (e) {
      document.getElementById('err').textContent = e.message || 'Unlock failed';
    });
  }

  document.getElementById('unlockBtn').addEventListener('click', unlock);
  document.getElementById('k').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') unlock();
  });

  document.getElementById('lockBtn').addEventListener('click', function () {
    localStorage.removeItem('pk');
    location.reload();
  });

  document.getElementById('addCBtn').addEventListener('click', function () {
    api('/admin/api/channels', {
      method: 'POST',
      body: JSON.stringify({ name: document.getElementById('cn').value, pin: document.getElementById('cp').value })
    }).then(function () {
      document.getElementById('cn').value = '';
      document.getElementById('cp').value = '';
      load();
    });
  });

  document.getElementById('addUBtn').addEventListener('click', function () {
    api('/admin/api/users', {
      method: 'POST',
      body: JSON.stringify({ username: document.getElementById('un').value, password: document.getElementById('up').value })
    }).then(function () {
      document.getElementById('un').value = '';
      document.getElementById('up').value = '';
      load();
    });
  });

  document.getElementById('vBtn').addEventListener('click', function () {
    api('/admin/api/vouchers', {
      method: 'POST',
      body: JSON.stringify({ plan: document.getElementById('vp').value, count: Number(document.getElementById('vn').value) })
    }).then(function (d) {
      document.getElementById('codes').textContent = d.codes.join(String.fromCharCode(10));
      return load();
    }).catch(function (e) {
      document.getElementById('codes').textContent = e.message || 'Request failed';
    });
  });

  document.getElementById('cl').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-action]');
    if (!btn) return;
    var name = encodeURIComponent(btn.dataset.name);
    if (btn.dataset.action === 'reset') {
      api('/admin/api/rooms/' + name + '/close', { method: 'POST' }).then(load);
    } else if (btn.dataset.action === 'delchan') {
      api('/admin/api/channels/' + name, { method: 'DELETE' }).then(load);
    }
  });

  document.getElementById('ul').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-action]');
    if (!btn || btn.disabled) return;
    var base = '/admin/api/users/' + encodeURIComponent(btn.dataset.name);
    if (btn.dataset.action === 'tier') {
      userAction(btn, base + '/tier', 'POST', '', { planType: btn.dataset.plan });
    } else if (btn.dataset.action === 'seats') {
      userAction(btn, base + '/seats', 'POST', '', { seats: Number(btn.dataset.seats) });
    } else if (btn.dataset.action === 'escrow') {
      userAction(btn, base + '/approve-escrow', 'POST', 'Release the Perpetual Escrow Key of ' + btn.dataset.name + '? It works offline forever.');
    } else if (btn.dataset.action === 'quota') {
      userAction(btn, base + '/wan-reset', 'POST');
    } else if (btn.dataset.action === 'extend') {
      userAction(btn, base + '/extend', 'POST');
    } else if (btn.dataset.action === 'lifetime') {
      userAction(btn, base + '/lifetime', 'POST', 'Give ' + btn.dataset.name + ' T3 LIFETIME?');
    } else if (btn.dataset.action === 'cleardev') {
      userAction(btn, base + '/clear-devices', 'POST', 'Sign out every device of ' + btn.dataset.name + '?');
    } else if (btn.dataset.action === 'deluser') {
      userAction(btn, base, 'DELETE', 'Remove ' + btn.dataset.name + '?');
    }
  });

  document.getElementById('rl').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-id]');
    if (!btn || !confirm('Remove ' + btn.dataset.id + ' from the revocation list? Phones that have not heard it keep their key.')) return;
    api('/admin/api/revocations/' + encodeURIComponent(btn.dataset.id), { method: 'DELETE' }).then(load);
  });

  if (adminKey) {
    document.getElementById('k').value = adminKey;
    unlock();
  }

  setInterval(function () {
    if (document.getElementById('ui').style.display !== 'none') load().catch(function () {});
  }, 5000);
}());
</script>
</body>
</html>`;

interface AdminDeps {
  roomService: RoomServiceClient;
  activeSessions: Map<string, string>;
  channelPins: Map<string, string>;
  getRoomsSnapshot: () => Promise<unknown[]>;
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

  app.get('/', (_req, res) => res.redirect('/admin'));
  app.get('/health', async (_req, res) => {
    const rooms = await deps.getRoomsSnapshot().catch(() => []);
    res.json({
      service: 'ProxNode Cloud Gateway',
      status: 'online',
      uptimeSeconds: Math.floor((Date.now() - startTime) / 1000),
      channels: rooms.length,
    });
  });

  app.get('/admin', (_req, res) => res.type('html').send(ADMIN_HTML));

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
    });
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

  planAction('extend', (name) => applyPlan(name, 'MONTHLY', { monthlyMs: 30 * 24 * 60 * 60 * 1000 }));
  planAction('lifetime', (name) => applyPlan(name, 'LIFETIME'));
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

  app.delete('/admin/api/users/:u', auth, (req, res) => {
    const t = String(req.params.u ?? '').toLowerCase();
    let removed: UserRecord | undefined;
    updateUsers((users) => {
      removed = users.get(t);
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
    if (isFreeChannel(key)) return res.status(400).json({ error: 'Alpha and Bravo are permanent and PIN-free' });
    updateChannels((channels) => {
      channels.set(key, { name, pin, owner: channels.get(key)?.owner ?? '' });
    });
    pin ? deps.channelPins.set(key, pin) : deps.channelPins.delete(key);
    res.json({ ok: true });
  });

  app.delete('/admin/api/channels/:name', auth, async (req, res) => {
    const t = String(req.params.name ?? '').toLowerCase();
    if (isFreeChannel(t)) return res.status(400).json({ error: 'Alpha and Bravo are permanent' });
    let roomName = req.params.name;
    updateChannels((channels) => {
      roomName = channels.get(t)?.name ?? roomName;
      channels.delete(t);
    });
    deps.channelPins.delete(t);
    await deps.roomService.deleteRoom(roomName).catch(() => {});
    res.json({ ok: true });
  });

  app.post('/admin/api/rooms/:name/close', auth, async (req, res) => {
    await deps.roomService.deleteRoom(String(req.params.name ?? '')).catch(() => {});
    res.json({ ok: true });
  });
}
