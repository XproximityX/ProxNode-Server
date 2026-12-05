/**
 * Server tree, end to end: a scratch copy of this repo, a real livekit-server and real participants.
 *
 *   npm i --prefix <somewhere> @livekit/rtc-node
 *   RTC_NODE_DIR=<somewhere> node tests/integration.js
 *
 * Needs ports 3901 and 7880 free (stop a local ProxNode first). LIVEKIT_EXE overrides C:\livekit\livekit-server.exe.
 */
const assert = require('assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
const LIVEKIT_EXE = process.env.LIVEKIT_EXE || 'C:\\livekit\\livekit-server.exe';
const { Room } = require(require.resolve('@livekit/rtc-node', { paths: [process.env.RTC_NODE_DIR || REPO] }));
const PORT = 3901;
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = 'test-admin-key';
const HOUR = 3600_000;
const REGIONS = ['AU/NZ', 'US/NA', 'UK', 'EU', 'Global'];
const HUBS = ['Public', 'Industry & Trades', 'Outdoor & Marine', 'Off-Grid & Lifestyle'];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxnode-test-'));
let server, livekit, serverLog = '';
const rooms = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(what, check) {
  for (let i = 0; i < 120; i++) {
    try {
      const out = await check();
      if (out) return out;
    } catch {}
    await sleep(250);
  }
  throw new Error(`Timed out: ${what}\n${serverLog}`);
}

function scratchCopy() {
  fs.cpSync(path.join(REPO, 'src'), path.join(dir, 'src'), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(REPO, f), path.join(dir, f));
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  const index = path.join(dir, 'src', 'index.ts');
  const text = fs.readFileSync(index, 'utf8');
  assert.ok(text.includes('app.listen(3001,'), 'port to patch');
  fs.writeFileSync(index, text.replace('app.listen(3001,', `app.listen(${PORT},`));
  const users = ['alice', 'bob', 'carol', 'dave'].map((u) => `${u}:pass1234:pro`);
  fs.writeFileSync(path.join(dir, 'users.txt'), [...users, 'freddy:pass1234:free'].join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'channels.txt'), '');
  fs.writeFileSync(path.join(dir, 'admin.key'), KEY);
}

async function startServer() {
  server = spawn(process.execPath, [require.resolve('ts-node/dist/bin.js', { paths: [REPO] }), 'src/index.ts'], { cwd: dir });
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });
  await until('server start', async () => (await fetch(`${BASE}/health`)).ok);
}

async function stopServer() {
  const gone = new Promise((r) => server.once('exit', r));
  server.kill();
  await gone;
}

async function api(method, url, { token, admin, body } = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(admin ? { 'x-admin-key': KEY } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
}

async function expect(status, ...args) {
  const res = await api(...args);
  assert.equal(res.status, status, `${args[0]} ${args[1]} -> ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

const login = async (username) => (await expect(200, 'POST', '/login', { body: { username, password: 'pass1234' } })).authToken;

async function enter(token, roomName, pin = '') {
  const { token: jwt } = await expect(200, 'POST', '/token', { token, body: { roomName, pin } });
  const room = new Room();
  await room.connect('ws://127.0.0.1:7880', jwt, { autoSubscribe: true, dynacast: false });
  rooms.push(room);
  return room;
}

const tree = async (token) => expect(200, 'GET', '/rooms', { token });
const names = (list) => list.map((s) => s.name);
let passed = 0;
const ok = (what) => { passed++; console.log(`  ok ${what}`); };

async function run() {
  scratchCopy();
  livekit = spawn(LIVEKIT_EXE, ['--dev', '--bind', '127.0.0.1'], { stdio: 'ignore' });
  await until('livekit start', async () => (await fetch('http://127.0.0.1:7880')).ok);
  await startServer();
  const [alice, bob, carol, dave, freddy] = await Promise.all(['alice', 'bob', 'carol', 'dave', 'freddy'].map(login));

  let state = await tree(alice);
  assert.equal(state.servers.length, REGIONS.length * HUBS.length);
  assert.deepEqual(state.myServers, []);
  for (const region of REGIONS) {
    const hubs = state.servers.filter((s) => s.region === region);
    assert.deepEqual(names(hubs), HUBS);
    for (const s of hubs) {
      assert.ok(s.permanent && s.isLandingHub && !s.hasPin && s.visibility === 'listed');
      assert.deepEqual(names(s.subChannels), ['Lobby']);
      assert.equal(s.subChannels[0].roomKey, `${region} · ${s.name} · Lobby`);
    }
  }
  assert.ok(!state.rooms.some((r) => /alpha|bravo/i.test(r.name)));
  // The mesh carries 24 bytes of a channel name.
  const wire = state.servers.map((s) => Buffer.from(s.subChannels[0].roomKey.toLowerCase()).subarray(0, 24).toString('hex'));
  assert.equal(new Set(wire).size, wire.length);
  ok('every region has four landing hubs with a Lobby, and no cloud Alpha or Bravo');

  const hub = state.servers.find((s) => s.region === 'AU/NZ' && s.name === 'Industry & Trades');
  const hubSubs = `/servers/${hub.id}/subchannels`;
  for (const name of ['Alpha', 'bravo']) {
    await expect(400, 'POST', '/servers', { token: alice, body: { name, region: 'UK', visibility: 'listed' } });
    await expect(400, 'POST', hubSubs, { token: alice, body: { name } });
    await expect(403, 'POST', '/token', { token: alice, body: { roomName: name } });
    await expect(403, 'POST', '/proxy-token', { body: { t2AuthToken: alice, roomName: name } });
    await expect(400, 'POST', '/admin/api/channels', { admin: true, body: { name } });
  }
  ok('Alpha and Bravo are refused everywhere');

  await expect(403, 'POST', hubSubs, { token: freddy, body: { name: 'Welding' } });
  await expect(409, 'POST', hubSubs, { token: alice, body: { name: 'lobby' } });
  await expect(200, 'POST', hubSubs, { token: alice, body: { name: 'Welding' } });
  const { server: grown } = await expect(200, 'POST', hubSubs, { token: bob, body: { name: 'Sparkies' } });
  assert.deepEqual(grown.subChannels.map((c) => c.roomKey), [
    'AU/NZ · Industry & Trades · Lobby',
    'Welding · AU/NZ · Industry & Trades',
    'Sparkies · AU/NZ · Industry & Trades',
  ]);
  assert.deepEqual((await tree(alice)).ownedServers, []);
  await expect(400, 'DELETE', `/admin/api/servers/${hub.id}`, { admin: true });
  await expect(400, 'DELETE', `/admin/api${hubSubs}/lobby`, { admin: true });
  await expect(200, 'POST', '/token', { token: freddy, body: { roomName: 'AU/NZ · Public · Lobby' } });
  ok('hub sub-channels count against nobody; hubs and lobbies are permanent');

  const input = { name: 'Dig Crew', region: 'AU/NZ', category: 'Industry & Trades', visibility: 'listed', pin: '1234' };
  await expect(401, 'POST', '/servers', { body: input });
  await expect(403, 'POST', '/servers', { token: freddy, body: input });
  for (const bad of [{ pin: '12' }, { pin: 'abcd' }, { category: 'Corporate' }, { category: 'Nope' }, { region: 'Mars' }, { visibility: 'secret' }, { name: 'a/b' }, { name: 'x' }, { name: 'A'.repeat(21) }]) {
    await expect(400, 'POST', '/servers', { token: alice, body: { ...input, ...bad } });
  }
  await expect(409, 'POST', '/servers', { token: alice, body: { ...input, name: 'public' } });
  ok('refuses bad input, free accounts, Corporate and names too long for the mesh');

  const place = { region: 'AU/NZ', category: 'Industry & Trades', visibility: 'unlisted' };
  const deep = ['Fonterra', 'Waikato', 'Hautapu', 'Boiler House'];
  const companies = [];
  for (const [token, name, voice] of [[dave, 'Company1 Server', 'Steam'], [bob, 'Company2 Server', 'Water']]) {
    // A folder path sent with a new server is ignored: sub-categories are made inside it.
    const { server: made } = await expect(200, 'POST', '/servers', { token, body: { ...place, name, subCategories: ['Nope'] } });
    assert.deepEqual(made.folders, []);
    const dirs = `/servers/${made.id}/folders`;
    await expect(404, 'POST', dirs, { token, body: { name: 'Waikato', parentPath: ['Fonterra'] } });
    for (let i = 0; i < deep.length; i++) {
      await expect(200, 'POST', dirs, { token, body: { name: deep[i], parentPath: deep.slice(0, i) } });
    }
    await expect(400, 'POST', dirs, { token, body: { name: 'Fifth', parentPath: deep } });
    await expect(409, 'POST', dirs, { token, body: { name: 'fonterra' } });
    for (const bad of ['x'.repeat(25), 'Alpha', 'a/b', '']) await expect(400, 'POST', dirs, { token, body: { name: bad } });
    await expect(404, 'POST', `/servers/${made.id}/subchannels`, { token, body: { name: voice, folderPath: ['Nowhere'] } });
    const { server: full } = await expect(200, 'POST', `/servers/${made.id}/subchannels`, {
      token, body: { name: voice, folderPath: deep.map((s) => s.toLowerCase()) },
    });
    assert.deepEqual(full.folders.map((f) => f.path), deep.map((_, i) => deep.slice(0, i + 1)));
    assert.deepEqual(full.subChannels.map((c) => [c.name, c.folderPath, c.roomKey]), [
      ['Main', [], name],
      [voice, deep, `${name} / ${voice}`],
    ]);
    companies.push(full);
  }
  const [one, two] = companies;
  await expect(403, 'POST', `/servers/${one.id}/folders`, { token: freddy, body: { name: 'Free' } });
  await expect(404, 'POST', '/subcategories', { token: dave, body: { ...place, subCategories: ['Loose'] } }).catch((e) => {
    // Express answers an unknown route with HTML.
    if (!(e instanceof SyntaxError)) throw e;
  });
  const own = await tree(dave);
  assert.equal(own.subCategories, undefined);
  assert.ok(!own.servers.some((s) => s.id === one.id || s.id === two.id));
  assert.deepEqual(own.myServers[0].folders.map((f) => f.path.length), [1, 2, 3, 4]);

  const adminDirs = `/admin/api/servers/${one.id}/folders`;
  await expect(401, 'POST', adminDirs, { body: { name: 'Spare' } });
  await expect(200, 'POST', adminDirs, { admin: true, body: { name: 'Spare' } });
  await expect(200, 'POST', adminDirs, { admin: true, body: { name: 'Empty', parentPath: ['Spare'] } });
  await expect(200, 'POST', `/admin/api/servers/${one.id}/subchannels`, { admin: true, body: { name: 'Kiln', folderPath: ['Fonterra'] } });
  const dirsOf = async () => (await expect(200, 'GET', '/admin/api/servers', { admin: true })).servers.find((s) => s.id === one.id).folders;
  const find = (list, name) => list.find((f) => f.path[f.path.length - 1] === name).id;
  let list = await dirsOf();
  await expect(409, 'DELETE', `${adminDirs}/${find(list, 'Fonterra')}`, { admin: true });
  await expect(200, 'DELETE', `${adminDirs}/${find(list, 'Spare')}`, { admin: true });
  list = await dirsOf();
  assert.deepEqual(list.map((f) => f.path.length), [1, 2, 3, 4]);
  for (const s of companies) await expect(200, 'DELETE', `/admin/api/servers/${s.id}`, { admin: true });
  ok('Company1 and Company2 each hold their own Fonterra > Waikato > Hautapu > Boiler House and voice channels');

  const hubDirs = `/servers/${hub.id}/folders`;
  await expect(200, 'POST', hubDirs, { token: alice, body: { name: 'Trade Talk' } });
  await expect(200, 'POST', hubSubs, { token: alice, body: { name: 'Fitters', folderPath: ['Trade Talk'] } });
  ok('a landing hub takes sub-categories too');

  const before = Date.now();
  const { server: created } = await expect(200, 'POST', '/servers', { token: alice, body: input });
  assert.equal(created.hasPin, true);
  assert.equal('pin' in created, false);
  const saved = () => JSON.parse(fs.readFileSync(path.join(dir, 'servers.json'), 'utf8')).servers;
  const mineSaved = () => saved().find((s) => s.name === 'Dig Crew');
  const record = mineSaved();
  assert.equal(record.name, 'Dig Crew');
  assert.equal(record.category, 'Industry & Trades');
  assert.equal(record.region, 'AU/NZ');
  assert.equal(record.visibility, 'listed');
  assert.equal(record.pin, '1234');
  assert.equal(record.createdBy, 'alice');
  assert.ok(record.lastActiveAt >= before);
  assert.deepEqual(names(record.subChannels), ['Main']);
  await expect(403, 'POST', '/servers', { token: alice, body: { ...input, name: 'Second' } });
  ok('POST /servers stores every field and allows one server per user');

  const subs = `/servers/${created.id}/subchannels`;
  await expect(403, 'POST', subs, { token: bob, body: { name: 'Pit', pin: '0000' } });
  await expect(403, 'POST', subs, { token: bob, body: { name: 'Pit' } });
  await expect(409, 'POST', subs, { token: alice, body: { name: 'main', pin: '1234' } });
  for (let i = 1; i <= 7; i++) await expect(200, 'POST', subs, { token: alice, body: { name: `S${i}`, pin: '1234' } });
  await expect(403, 'POST', subs, { token: alice, body: { name: 'S8', pin: '1234' } });
  await expect(404, 'POST', '/servers/srv-nope/subchannels', { token: alice, body: { name: 'x1' } });
  assert.equal(mineSaved().subChannels.length, 8);
  ok('sub-channels need the PIN and stop at 8 including Main');

  const longest = 'B'.repeat(20);
  const { server: long } = await expect(200, 'POST', '/servers', { token: bob, body: { name: longest, region: 'EU', visibility: 'listed' } });
  await expect(200, 'POST', `/servers/${long.id}/subchannels`, { token: bob, body: { name: 'Crew' } });
  ok('the longest allowed server name still takes a sub-channel');

  await expect(403, 'POST', '/token', { token: bob, body: { roomName: 'Dig Crew', pin: '9999' } });
  await enter(freddy, 'AU/NZ · Public · Lobby');
  await until('lobby roster', async () => {
    const s = await tree(dave);
    const lobby = s.servers.find((x) => x.region === 'AU/NZ' && x.name === 'Public').subChannels[0];
    return lobby.activeCount === 1 && s.rooms.find((r) => r.name === lobby.roomKey)?.participants.includes('freddy');
  });
  await enter(alice, 'Dig Crew', '1234');
  await enter(bob, 'Dig Crew / S1', '1234');
  await enter(carol, 'Dig Crew / S1', '1234');
  state = await until('rosters', async () => {
    const s = await tree(dave);
    return s.rooms.find((r) => r.name === 'Dig Crew / S1')?.numParticipants === 2 && s.rooms.some((r) => r.name === 'Dig Crew') && s;
  });
  const listed = state.servers.find((s) => s.id === created.id);
  assert.equal(listed.subChannels.length, 8);
  assert.equal(listed.subChannels.find((c) => c.name === 'S1').activeCount, 2);
  assert.deepEqual(state.rooms.find((r) => r.name === 'Dig Crew').participants, ['alice']);
  assert.deepEqual(state.rooms.find((r) => r.name === 'Dig Crew / S1').participants.sort(), ['bob', 'carol']);
  assert.ok(!JSON.stringify(state).includes('1234'));
  ok('GET /rooms lists the tree and callsigns per sub-channel, never the PIN');

  const { server: hidden } = await expect(200, 'POST', '/servers', { token: carol, body: { name: 'Hush', region: 'UK', visibility: 'unlisted' } });
  await enter(dave, 'Hush');
  const mine = await until('owner roster', async () => {
    const s = await tree(carol);
    return s.rooms.find((r) => r.name === 'Hush')?.participants.includes('dave') && s;
  });
  assert.deepEqual(names(mine.myServers), ['Hush']);
  assert.deepEqual(mine.ownedServers, ['Hush']);
  assert.ok(!mine.servers.some((s) => s.id === hidden.id));
  const stranger = await tree(bob);
  assert.ok(!stranger.servers.some((s) => s.id === hidden.id));
  assert.ok(!stranger.rooms.some((r) => r.name === 'Hush'));
  const anonymous = await expect(200, 'GET', '/rooms');
  assert.equal(anonymous.servers, undefined);
  assert.equal(anonymous.myServers, undefined);
  ok('an unlisted server and its people show to the owner, not to others');

  for (const url of ['/admin/api/servers', '/admin/api/channels']) {
    await expect(401, 'GET', url);
    const admin = await expect(200, 'GET', url, { admin: true });
    assert.deepEqual(names(admin.servers.filter((s) => !s.isLandingHub)).sort(), [longest, 'Dig Crew', 'Hush'].sort());
    const dig = admin.servers.find((s) => s.name === 'Dig Crew');
    assert.equal(dig.pin, '1234');
    assert.equal(dig.createdBy, 'alice');
    assert.equal(dig.subChannels.length, 8);
    assert.equal(dig.subChannels.find((c) => c.name === 'Main').hidesInMs, -1);
    const idle = dig.subChannels.find((c) => c.name === 'S2');
    assert.ok(idle.hidesInMs > 23 * HOUR && idle.erasedInMs > 71 * HOUR);
    assert.ok(admin.rooms.some((r) => r.name === 'Dig Crew / S1' && r.participants.length === 2));
  }
  ok('admin endpoints return the whole hierarchy with PIN, owner and timers');

  const make = { name: 'Depot', region: 'US/NA', visibility: 'unlisted', pin: '4321', owner: 'Dave' };
  await expect(401, 'POST', '/admin/api/servers', { body: make });
  await expect(404, 'POST', '/admin/api/servers', { admin: true, body: { ...make, owner: 'nobody' } });
  await expect(403, 'POST', '/admin/api/servers', { admin: true, body: { ...make, owner: 'alice' } });
  const { id } = await expect(200, 'POST', '/admin/api/servers', { admin: true, body: make });
  assert.equal(saved().find((s) => s.id === id).createdBy, 'dave');
  await expect(200, 'POST', '/admin/api/servers', { admin: true, body: { name: 'Ownerless 1', region: 'Global', visibility: 'listed' } });
  await expect(200, 'POST', '/admin/api/servers', { admin: true, body: { name: 'Ownerless 2', region: 'Global', visibility: 'listed' } });
  // Blank region and category default to AU/NZ and Public.
  await expect(200, 'POST', '/admin/api/servers', { admin: true, body: { name: 'Blanks', region: '', category: '', visibility: 'listed' } });
  await expect(200, 'POST', `/admin/api/servers/${id}/subchannels`, { admin: true, body: { name: 'Bay' } });
  const bay = saved().find((s) => s.id === id).subChannels.find((c) => c.name === 'Bay');
  await expect(200, 'DELETE', `/admin/api/servers/${id}/subchannels/${bay.id}`, { admin: true });
  await expect(400, 'DELETE', `/admin/api/servers/${id}/subchannels/main`, { admin: true });
  await expect(200, 'DELETE', `/admin/api/servers/${id}`, { admin: true });
  assert.ok(!saved().some((s) => s.id === id));
  ok('admin creates and deletes servers and sub-channels');

  const guess = (pin) => ({ token: bob, body: { roomName: 'Dig Crew', pin } });
  const join = (status, pin) => expect(status, 'POST', '/token', guess(pin));
  await join(200, '1234'); // forgets the wrong PINs above
  for (let i = 0; i < 4; i++) await join(403, '0000');
  await join(200, '1234');
  for (let i = 0; i < 3; i++) await join(403, '0000');
  for (let i = 0; i < 6; i++) await join(403, '');
  await expect(403, 'POST', subs, { token: bob, body: { name: 'Pit', pin: '0000' } });
  // A valid PIN of another server must not reset the count.
  await expect(200, 'POST', '/admin/api/servers', { admin: true, body: { name: 'Decoy', region: 'AU/NZ', visibility: 'listed', pin: '5555' } });
  await until('decoy', async () => (await api('POST', '/token', { token: bob, body: { roomName: 'Decoy', pin: '5555' } })).status === 200);
  await expect(403, 'POST', '/proxy-token', { body: { t2AuthToken: bob, roomName: 'Dig Crew', pin: '0000' } });
  const locked = await join(429, '1234');
  assert.equal(locked.error, 'Too many wrong PIN attempts. Try again in 5 minutes.');
  await expect(429, 'POST', subs, { token: bob, body: { name: 'Pit', pin: '1234' } });
  await expect(429, 'POST', '/proxy-token', { body: { t2AuthToken: bob, roomName: 'Dig Crew', pin: '1234' } });
  await expect(429, 'POST', '/token', { token: dave, body: { roomName: 'Dig Crew', pin: '1234' } }); // same address
  ok('5 wrong PINs lock the account and address with 429');

  await Promise.all(rooms.splice(0).map((r) => r.disconnect()));
  await sleep(1000);
  await stopServer();
  const age = (hours) => {
    const servers = saved();
    for (const s of servers.filter((x) => x.name === 'Dig Crew' || x.id === hub.id)) {
      s.lastActiveAt = Date.now() - hours * HOUR;
      for (const c of [...s.subChannels, ...s.folders]) c.lastActiveAt = s.lastActiveAt;
    }
    fs.writeFileSync(path.join(dir, 'servers.json'), JSON.stringify({ servers }));
  };
  age(25);
  // LiveKit keeps emptied rooms for a while; a fresh one has none, as after a day.
  livekit.kill();
  await sleep(1000);
  livekit = spawn(LIVEKIT_EXE, ['--dev', '--bind', '127.0.0.1'], { stdio: 'ignore' });
  await until('livekit restart', async () => (await fetch('http://127.0.0.1:7880')).ok);
  await startServer();
  state = await tree(await login('alice'));
  assert.ok(!state.servers.some((s) => s.name === 'Dig Crew'));
  assert.equal(state.myServers.find((s) => s.name === 'Dig Crew').subChannels.length, 8);
  ok('after 24 h empty: gone from the public tree, still with its owner after a restart');

  await stopServer();
  age(73);
  await startServer();
  state = await until('purge', async () => {
    const s = await tree(await login('alice'));
    return s.myServers.length === 0 && s;
  });
  assert.ok(!saved().some((s) => s.name === 'Dig Crew'));
  assert.deepEqual(names(state.servers.find((s) => s.id === hub.id).subChannels), ['Lobby']);
  await until('empty sub-category purge', async () => {
    const s = await tree(await login('alice'));
    return s.servers.find((x) => x.id === hub.id).folders.length === 0;
  });
  ok('after 72 h empty: erased, while the hub and its Lobby remain');

  console.log(`${passed} checks passed`);
}

run()
  .then(() => 0, (err) => { console.error(err); console.error(serverLog); return 1; })
  .then(async (code) => {
    await Promise.all(rooms.map((r) => r.disconnect().catch(() => {})));
    server?.kill();
    livekit?.kill();
    await sleep(500);
    try {
      fs.unlinkSync(path.join(dir, 'node_modules'));
    } catch {
      try { fs.rmdirSync(path.join(dir, 'node_modules')); } catch {}
    }
    // Never recurse into the junction.
    if (!fs.existsSync(path.join(dir, 'node_modules'))) fs.rmSync(dir, { recursive: true, force: true });
    process.exit(code);
  });
