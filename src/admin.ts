import express, { Request, Response, NextFunction } from 'express';
import fs from 'fs';
import path from 'path';
import { RoomServiceClient } from 'livekit-server-sdk';
import {
  FREE_WAN_SEC,
  isFreeChannel,
  loadUsers,
  todayUTC,
  updateChannels,
  updateUsers,
  wanUsedToday,
} from './store';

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
.tier{padding:4px 10px;font-size:12px;min-width:56px}
.free{background:#3f3f46}
.pro{background:#16a34a}
.item{display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid #222}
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
    <h3>Users</h3>
    <div class="row">
      <input id="un" placeholder="Username"/>
      <input id="up" placeholder="Password"/>
      <button id="addUBtn">Save</button>
    </div>
    <div id="ul"></div>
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

      document.getElementById('ul').innerHTML = s.users.map(function (u) {
        var isFree = u.tier === 'free';
        return '<div class="item"><div><b>' + esc(u.username) + '</b> ' +
          (u.online ? '[ONLINE] ' : '') +
          '<span style="color:#a1a1aa;font-size:12px">' +
          (isFree ? 'WAN ' + Math.floor(u.wanUsedSec / 60) + 'm / ' + s.freeWanMinutes + 'm' : 'WAN unlimited') +
          '</span></div><div>' +
          '<button class="tier ' + (isFree ? 'free' : 'pro') + '" title="Switch to ' + (isFree ? 'PRO' : 'FREE') +
          '" data-action="tier" data-name="' + esc(u.username) + '">' + (isFree ? 'FREE' : 'PRO') + '</button> ' +
          '<button class="del" data-action="deluser" data-name="' + esc(u.username) + '">Remove</button></div></div>';
      }).join('');
    });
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
    if (!btn) return;
    if (btn.dataset.action === 'tier') {
      api('/admin/api/users/' + encodeURIComponent(btn.dataset.name) + '/tier', { method: 'POST' }).then(load);
    } else if (btn.dataset.action === 'deluser') {
      api('/admin/api/users/' + encodeURIComponent(btn.dataset.name), { method: 'DELETE' }).then(load);
    }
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

  app.get('/admin/api/state', auth, async (_req, res) => {
    const rooms = await deps.getRoomsSnapshot().catch(() => []);
    const online = new Set(Array.from(deps.activeSessions.values()).map((u) => u.toLowerCase()));
    res.json({
      uptimeSeconds: Math.floor((Date.now() - startTime) / 1000),
      activeSessions: deps.activeSessions.size,
      freeWanMinutes: FREE_WAN_SEC / 60,
      users: Array.from(loadUsers().values()).map((u) => ({
        username: u.username,
        online: online.has(u.username.toLowerCase()),
        tier: u.tier,
        wanUsedSec: wanUsedToday(u),
      })),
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
      users.set(u.toLowerCase(), {
        username: u,
        password: p,
        tier: old?.tier ?? 'pro',
        wanUsedSec: old?.wanUsedSec ?? 0,
        wanResetDate: old?.wanResetDate ?? todayUTC(),
      });
    });
    res.json({ ok: true });
  });

  app.post('/admin/api/users/:u/tier', auth, (req, res) => {
    let tier = '';
    updateUsers((users) => {
      const user = users.get(String(req.params.u ?? '').toLowerCase());
      if (!user) return;
      user.tier = user.tier === 'free' ? 'pro' : 'free';
      tier = user.tier;
    });
    return tier ? res.json({ ok: true, tier }) : res.status(404).json({ error: 'Not found' });
  });

  app.delete('/admin/api/users/:u', auth, (req, res) => {
    const t = String(req.params.u ?? '').toLowerCase();
    let found = false;
    updateUsers((users) => { found = users.delete(t); });
    if (!found) return res.status(404).json({ error: 'Not found' });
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
