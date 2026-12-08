// Unit tests for the Worker's auth: owner vs invite codes, revoke, reissue,
// "added by", hash-only storage and the sign-in limit. Runs the real
// worker.js against an in-memory SQLite database that stands in for D1, with
// the real migrations applied.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { pack, PANEL_W, PANEL_H } from '../public/epd.js';

const root = fileURLToPath(new URL('..', import.meta.url));
// worker.js imports the bundled web page; build it the way wrangler does.
execFileSync(process.execPath, ['tools/embed-assets.mjs'], { cwd: root });
const { default: worker, batteryDaysLeft, nextChangeAt } = await import('../src/worker.js');

const OWNER = 'dev-password';
const FRAME = 'dev-frame-token';

// The small part of the D1 API the Worker uses.
class FakeD1 {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    for (const file of readdirSync(`${root}/migrations`).sort()) {
      this.db.exec(readFileSync(`${root}/migrations/${file}`, 'utf8'));
    }
    this.writes = 0;
  }
  prepare(sql) {
    return new FakeStatement(this, sql, []);
  }
  async batch(statements) {
    return statements.map((s) => ({ results: s.rows() }));
  }
}

class FakeStatement {
  constructor(d1, sql, params) {
    Object.assign(this, { d1, sql, params });
  }
  bind(...params) {
    return new FakeStatement(this.d1, this.sql, params.map((p) =>
      p instanceof ArrayBuffer ? new Uint8Array(p) : typeof p === 'boolean' ? Number(p) : p ?? null));
  }
  rows() {
    if (!/^\s*SELECT/i.test(this.sql)) this.d1.writes++;
    return this.d1.db.prepare(this.sql).all(...this.params);
  }
  async first() { return this.rows()[0] ?? null; }
  async all() { return { results: this.rows() }; }
  async run() {
    if (/RETURNING/i.test(this.sql)) return { meta: { changes: this.rows().length } };
    this.d1.writes++;
    const r = this.d1.db.prepare(this.sql).run(...this.params);
    return { meta: { changes: Number(r.changes) } };
  }
}

let env;
beforeEach(() => {
  env = { DB: new FakeD1(), UPLOAD_PASSWORD: OWNER, FRAME_TOKEN: FRAME };
});

function call(method, path, { token, ip = '203.0.113.1', body, form } = {}) {
  const headers = {};
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  if (ip) headers['CF-Connecting-IP'] = ip;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return worker.fetch(new Request(`http://local${path}`, {
    method, headers, body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
  }), env);
}

async function addPerson(name) {
  const res = await call('POST', '/api/people', { token: OWNER, body: { name } });
  assert.equal(res.status, 201);
  return res.json();
}

function uploadForm() {
  const form = new FormData();
  form.append('frame', new Blob([pack(new Uint8Array(PANEL_W * PANEL_H).fill(1))]), 'frame.bin');
  form.append('preview', new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])]), 'preview.jpg');
  return form;
}

test('the owner password works as before and is reported as the owner', async () => {
  const res = await call('GET', '/api/state', { token: OWNER });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).me, { role: 'owner', name: 'Owner' });
});

test('missing and wrong credentials are refused', async () => {
  assert.equal((await call('GET', '/api/state')).status, 401);
  assert.equal((await call('GET', '/api/state', { token: 'nope' })).status, 401);
  assert.equal((await call('GET', '/api/state', { token: FRAME })).status, 401);
});

test('the owner adds a person; the code is shown once and works', async () => {
  const { person, code } = await addPerson('Grandma');
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(person.name, 'Grandma');
  assert.equal(person.revoked, false);
  assert.equal(person.lastUsedAt, null);

  const res = await call('GET', '/api/state', { token: code });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).me, { role: 'person', name: 'Grandma' });

  // Typed casually: lower case, spaces instead of dashes.
  const casual = code.toLowerCase().replaceAll('-', ' ');
  assert.equal((await call('GET', '/api/state', { token: casual })).status, 200);

  // The list never contains the code.
  const list = await (await call('GET', '/api/people', { token: OWNER })).json();
  assert.equal(list.people.length, 1);
  assert.ok(list.people[0].lastUsedAt > 0);
  assert.ok(!JSON.stringify(list).includes(code.replaceAll('-', '')));
});

test('codes are stored only as a hash', async () => {
  const { code } = await addPerson('Grandma');
  const bare = code.replaceAll('-', '');
  const rows = env.DB.db.prepare('SELECT * FROM people').all();
  const dump = JSON.stringify(rows);
  assert.ok(!dump.includes(bare) && !dump.includes(code) && !dump.includes(bare.toLowerCase()));
  assert.match(rows[0].code_hash, /^[0-9a-f]{64}$/);
});

test('names are checked', async () => {
  const add = (name) => call('POST', '/api/people', { token: OWNER, body: { name } });
  assert.equal((await add('')).status, 400);
  assert.equal((await add('   ')).status, 400);
  assert.equal((await add('x'.repeat(41))).status, 400);
  assert.equal((await add('owner')).status, 400);
  assert.equal((await add('Grandma')).status, 201);
  assert.equal((await add('grandma')).status, 409);
});

test('a person can use the library but cannot manage people', async () => {
  const { person, code } = await addPerson('Grandma');
  assert.equal((await call('GET', '/api/people', { token: code })).status, 403);
  assert.equal((await call('POST', '/api/people', { token: code, body: { name: 'Mallory' } })).status, 403);
  assert.equal((await call('POST', `/api/people/${person.id}/revoke`, { token: code })).status, 403);
  assert.equal((await call('POST', `/api/people/${person.id}/reissue`, { token: code })).status, 403);

  const up = await call('POST', '/api/photos', { token: code, form: uploadForm() });
  assert.equal(up.status, 201);
  const { id } = await up.json();
  assert.equal((await call('POST', `/api/photos/${id}/next`, { token: code })).status, 200);
  assert.equal((await call('PUT', '/api/settings', { token: code, body: { flip: true } })).status, 200);
  assert.equal((await call('DELETE', `/api/photos/${id}`, { token: code })).status, 200);
});

test('photos record who added them; old photos have no value', async () => {
  const { code } = await addPerson('Grandma');
  env.DB.db.prepare("INSERT INTO photos (id, created_at, frame, preview) VALUES ('" + 'a'.repeat(32) + "', 1, x'00', x'00')").run();
  const mine = await (await call('POST', '/api/photos', { token: OWNER, form: uploadForm() })).json();
  const hers = await (await call('POST', '/api/photos', { token: code, form: uploadForm() })).json();
  assert.equal(mine.addedBy, 'Owner');
  assert.equal(hers.addedBy, 'Grandma');
  const photos = (await (await call('GET', '/api/state', { token: code })).json()).photos;
  const by = Object.fromEntries(photos.map((p) => [p.id, p.addedBy]));
  assert.deepEqual(by, { [mine.id]: 'Owner', [hers.id]: 'Grandma', ['a'.repeat(32)]: null });
});

test('revoking stops the code; reissuing gives a new code and kills the old one', async () => {
  const { person, code } = await addPerson('Grandma');
  const revoked = await (await call('POST', `/api/people/${person.id}/revoke`, { token: OWNER })).json();
  assert.equal(revoked.person.revoked, true);
  assert.equal((await call('GET', '/api/state', { token: code })).status, 401);

  const reissued = await call('POST', `/api/people/${person.id}/reissue`, { token: OWNER });
  assert.equal(reissued.status, 200);
  const { person: again, code: fresh } = await reissued.json();
  assert.notEqual(fresh, code);
  assert.equal(again.revoked, false);
  assert.equal(again.id, person.id);
  assert.equal((await call('GET', '/api/state', { token: fresh })).status, 200);
  assert.equal((await call('GET', '/api/state', { token: code })).status, 401);

  // Reissue on an active person also retires the old code.
  const third = (await (await call('POST', `/api/people/${person.id}/reissue`, { token: OWNER })).json()).code;
  assert.equal((await call('GET', '/api/state', { token: fresh })).status, 401);
  assert.equal((await call('GET', '/api/state', { token: third })).status, 200);

  assert.equal((await call('POST', `/api/people/${'0'.repeat(32)}/revoke`, { token: OWNER })).status, 404);
});

test('ten failures lock that IP out, even for a correct password, but not other IPs or the frame', async () => {
  const bad = '198.51.100.7';
  for (let i = 1; i < 10; i++) assert.equal((await call('GET', '/api/state', { token: `wrong${i}`, ip: bad })).status, 401);
  const tenth = await call('GET', '/api/state', { token: 'wrong10', ip: bad });
  assert.equal(tenth.status, 429);
  assert.equal(tenth.headers.get('retry-after'), '900');
  const body = await tenth.json();
  assert.equal(body.error, 'Too many attempts. Try again in 15 minutes.');
  assert.equal(body.retryAfter, 900);

  const locked = await call('GET', '/api/state', { token: OWNER, ip: bad });
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get('retry-after')) <= 900);

  assert.equal((await call('GET', '/api/state', { token: OWNER, ip: '198.51.100.8' })).status, 200);
  // The frame behind the same home IP keeps working.
  const frame = await call('GET', '/api/frame/next', { token: FRAME, ip: bad });
  assert.equal(frame.status, 204);
  // A wrong frame token is not counted and never gets 429.
  for (let i = 0; i < 12; i++) assert.equal((await call('GET', '/api/frame/next', { token: 'x', ip: '198.51.100.9' })).status, 401);
  assert.equal((await call('GET', '/api/state', { token: OWNER, ip: '198.51.100.9' })).status, 200);
});

test('the lockout ends when the window runs out, and old windows reset', async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const ip = '198.51.100.20';
  for (let i = 0; i < 10; i++) await call('GET', '/api/state', { token: 'wrong', ip });
  assert.equal((await call('GET', '/api/state', { token: OWNER, ip })).status, 429);
  now += 14 * 60_000;
  const res = await call('GET', '/api/state', { token: OWNER, ip });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '60');
  now += 60_000;
  assert.equal((await call('GET', '/api/state', { token: OWNER, ip })).status, 200);

  // Nine failures, then a long pause: the count starts again.
  for (let i = 0; i < 9; i++) await call('GET', '/api/state', { token: 'wrong', ip: '198.51.100.21' });
  now += 16 * 60_000;
  assert.equal((await call('GET', '/api/state', { token: 'wrong', ip: '198.51.100.21' })).status, 401);
  assert.equal(env.DB.db.prepare("SELECT count FROM auth_failures WHERE ip = '198.51.100.21'").get().count, 1);
});

test('a valid credential does not reset the count (no guessing between successes)', async () => {
  const { code } = await addPerson('Grandma');
  const ip = '198.51.100.30';
  for (let i = 0; i < 9; i++) await call('GET', '/api/state', { token: 'wrong', ip });
  assert.equal((await call('GET', '/api/state', { token: code, ip })).status, 200);
  assert.equal((await call('GET', '/api/state', { token: 'wrong', ip })).status, 429);
});

test('requests with a valid credential do not write to the database', async () => {
  const { code } = await addPerson('Grandma');
  await call('GET', '/api/state', { token: code }); // first use records last_used_at
  env.DB.writes = 0;
  for (let i = 0; i < 5; i++) {
    assert.equal((await call('GET', '/api/state', { token: OWNER })).status, 200);
    assert.equal((await call('GET', '/api/state', { token: code })).status, 200);
  }
  assert.equal(env.DB.writes, 0);
});

test('without CF-Connecting-IP (local dev) requests share one bucket', async () => {
  for (let i = 0; i < 10; i++) await call('GET', '/api/state', { token: 'wrong', ip: null });
  assert.equal((await call('GET', '/api/state', { token: OWNER, ip: null })).status, 429);
  assert.equal((await call('GET', '/api/state', { token: OWNER, ip: '192.0.2.1' })).status, 200);
});

test('on wall power the frame is told to come back in 30 seconds', async () => {
  const wall = await call('GET', '/api/frame/next?usb=1&bat=0&chg=0&pct=-1', { token: FRAME });
  assert.equal(wall.headers.get('x-sleep-seconds'), '30');
  const battery = await call('GET', '/api/frame/next?usb=0&bat=1&chg=0&pct=80', { token: FRAME });
  assert.equal(battery.headers.get('x-sleep-seconds'), '1800');
});

test('estimates the time to a full charge from how fast the percentage rises', async () => {
  const status = () => JSON.parse(env.DB.db.prepare("SELECT v FROM kv WHERE k = 'frame_status'").get().v);
  const checkIn = (pct, chg = 1) => call('GET', `/api/frame/next?usb=1&bat=1&chg=${chg}&pct=${pct}`, { token: FRAME });
  // Pretend the charge so far took `minutes`.
  const age = (minutes) => {
    const s = status();
    s.chargeSince.at -= minutes * 60000;
    env.DB.db.prepare("UPDATE kv SET v = ? WHERE k = 'frame_status'").run(JSON.stringify(s));
  };

  await checkIn(40);
  assert.equal(status().chargeMinutesLeft, null, 'no estimate on the first reading');
  assert.equal(status().chargeSince.pct, 40);

  age(30);
  await checkIn(41);
  assert.equal(status().chargeMinutesLeft, null, 'one percent is too little to go on');

  await checkIn(50);   // 10% in 30 minutes: 3 minutes a percent, 50% to go
  assert.equal(status().chargeMinutesLeft, 150);

  await checkIn(100, 2);
  assert.equal(status().chargeMinutesLeft, null);
  assert.equal(status().chargeSince, null);

  await checkIn(60);
  age(30);
  await checkIn(55);   // dropped: unplugged in between, so start again
  assert.equal(status().chargeSince.pct, 55);
  assert.equal(status().chargeMinutesLeft, null);
});

// ------------------------------------------------- battery history and alerts

import { generateKeyPairSync } from 'node:crypto';

const kv = (key) => {
  const row = env.DB.db.prepare('SELECT v FROM kv WHERE k = ?').get(key);
  return row ? JSON.parse(row.v) : undefined;
};
const frameCheckIn = (query) => call('GET', `/api/frame/next?${query}`, { token: FRAME });

test('battery history logs changes, not every check-in', async () => {
  await frameCheckIn('usb=0&bat=1&chg=0&pct=80&mv=4000');
  await frameCheckIn('usb=0&bat=1&chg=0&pct=80&mv=4000');   // same reading, seconds later: skipped
  await new Promise((r) => setTimeout(r, 2));
  await frameCheckIn('usb=0&bat=1&chg=0&pct=79&mv=3990');
  await new Promise((r) => setTimeout(r, 2));
  await frameCheckIn('usb=1&bat=1&chg=1&pct=79&mv=4050');   // plugged in: state changed
  await frameCheckIn('usb=1&bat=0&chg=0&pct=-1');           // no battery: nothing to log
  const { points } = await (await call('GET', '/api/battery', { token: OWNER })).json();
  assert.deepEqual(points.map((p) => [p.pct, p.state]), [[80, 'battery'], [79, 'battery'], [79, 'charging']]);
});

// Stands in for Apple: records what the Worker sends.
function fakeApple(t, status = 200, reason = '') {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return new Response(reason, { status });
  };
  t.after(() => { globalThis.fetch = real; });
  return sent;
}

function withPushKey() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  Object.assign(env, {
    APNS_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    APNS_KEY_ID: 'TESTKEY123', APNS_TEAM_ID: 'TEAM123456', APNS_TOPIC: 'com.example.frame',
  });
}
const TOKEN = 'ab'.repeat(32);
const registerPhone = (sandbox = true) =>
  call('POST', '/api/push/devices', { token: OWNER, body: { token: TOKEN, sandbox } });

test('a low battery sends one alert, and another only after a charge', async (t) => {
  const sent = fakeApple(t);
  withPushKey();
  assert.equal((await registerPhone()).status, 200);

  await frameCheckIn('usb=0&bat=1&chg=0&pct=40');
  assert.equal(sent.length, 0);
  await frameCheckIn('usb=0&bat=1&chg=0&pct=15');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, `https://api.sandbox.push.apple.com/3/device/${TOKEN}`);
  assert.equal(sent[0].headers['apns-topic'], 'com.example.frame');
  assert.match(sent[0].headers.authorization, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.equal(sent[0].body.aps.alert.title, 'Photoframe battery is low');
  assert.match(sent[0].body.aps.alert.body, /15%.*Plug the frame in/);

  await frameCheckIn('usb=0&bat=1&chg=0&pct=12');
  assert.equal(sent.length, 1, 'no repeat while it stays low');
  await frameCheckIn('usb=1&bat=1&chg=1&pct=13');
  await frameCheckIn('usb=0&bat=1&chg=0&pct=90');
  await frameCheckIn('usb=0&bat=1&chg=0&pct=14');
  assert.equal(sent.length, 2, 'alerts again after a charge');
  assert.equal(sent[1].headers.authorization, sent[0].headers.authorization,
    'the sign-in token is reused: Apple refuses frequent new ones');
});

test('no push key or no phone: nothing is sent and the frame is still served', async (t) => {
  const sent = fakeApple(t);
  assert.equal((await frameCheckIn('usb=0&bat=1&chg=0&pct=5')).headers.get('x-sleep-seconds'), '1800');
  assert.equal(sent.length, 0);
  assert.equal((await (await call('GET', '/api/state', { token: OWNER })).json()).alerts.configured, false);
  withPushKey();
  await frameCheckIn('usb=0&bat=1&chg=0&pct=5');
  assert.equal(sent.length, 0);
  // Turning alerts on while it is already low still tells you.
  await registerPhone(false);
  await frameCheckIn('usb=0&bat=1&chg=0&pct=5');
  assert.equal(sent.length, 1);
  assert.match(sent[0].url, /^https:\/\/api\.push\.apple\.com\//);
});

test('offline for three days after a low battery sends one alert', async (t) => {
  const sent = fakeApple(t);
  withPushKey();
  await registerPhone();
  const tick = async (daysLater) => {
    const waits = [];
    await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  };
  const backdate = (days) => {
    const s = kv('frame_status');
    s.seenAt -= days * 24 * 60 * 60 * 1000;
    env.DB.db.prepare("UPDATE kv SET v = ? WHERE k = 'frame_status'").run(JSON.stringify(s));
  };

  await frameCheckIn('usb=0&bat=1&chg=0&pct=60');
  backdate(5);
  await tick();
  assert.equal(sent.length, 0, 'offline with a healthy battery is not this alert');

  await frameCheckIn('usb=0&bat=1&chg=0&pct=18');
  backdate(2);
  await tick();
  assert.equal(sent.length, 0, 'two days is too soon');
  backdate(1.5);
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.aps.alert.title, 'Photoframe is offline');
  assert.match(sent[0].body.aps.alert.body, /3 days.*18%/);
  await tick();
  assert.equal(sent.length, 1, 'only once');

  await frameCheckIn('usb=0&bat=1&chg=0&pct=18');   // it came back: armed again
  backdate(4);
  await tick();
  assert.equal(sent.length, 2);
});

test('a token Apple rejects is forgotten', async (t) => {
  fakeApple(t, 410, '{"reason":"Unregistered"}');
  withPushKey();
  await registerPhone();
  const result = await (await call('POST', '/api/push/test', { token: OWNER })).json();
  assert.deepEqual(result, { configured: true, sent: 0, refused: 'Unregistered' });
  assert.equal(env.DB.db.prepare('SELECT COUNT(*) AS n FROM push_devices').get().n, 0);
});

// ------------------------------------------------------- forecast, next change

test('battery forecast: days until the plug-it-in level, from the current run on battery', () => {
  const H = 3_600_000;
  const run = [
    { t: 0, pct: 60, state: 'battery' },
    { t: 1 * H, pct: 70, state: 'charging' },
    { t: 2 * H, pct: 95, state: 'battery' },      // unplugged here
    { t: 50 * H, pct: 85, state: 'battery' },     // 10% in 48 h = 5% a day
  ];
  assert.equal(batteryDaysLeft(run), 14);         // (85 - 15) / 5
  assert.equal(batteryDaysLeft(run.slice(0, 3)), null, 'one reading is not a trend');
  assert.equal(batteryDaysLeft([...run, { t: 51 * H, pct: 85, state: 'charging' }]), null, 'plugged in');
  assert.equal(batteryDaysLeft([{ t: 0, pct: 90, state: 'battery' }, { t: 3 * H, pct: 80, state: 'battery' }]), null,
    'under 12 hours is too short');
  assert.equal(batteryDaysLeft([]), null);
});

test('next change: the first check-in once a change is due', () => {
  const M = 60_000;
  const base = { settings: { checkMinutes: 30, rotateMinutes: 120 }, lastChangeAt: 0, photoCount: 5, soon: false };
  const frame = { seenAt: 100 * M, onUsb: false };
  assert.equal(nextChangeAt({ ...base, frame }), 130 * M, 'due at 119 min, next check-in at 130');
  assert.equal(nextChangeAt({ ...base, frame: { seenAt: 40 * M, onUsb: false } }), 130 * M, 'waits for the third check-in');
  assert.equal(nextChangeAt({ ...base, frame: { seenAt: 100 * M, onUsb: true } }), 119 * M, 'on wall power: as soon as it is due');
  assert.equal(nextChangeAt({ ...base, lastChangeAt: 90 * M, soon: true, frame }), 130 * M, 'a pinned or new picture');
  assert.equal(nextChangeAt({ ...base, settings: { checkMinutes: 30, rotateMinutes: 0 }, frame }), null, 'rotation off');
  assert.equal(nextChangeAt({ ...base, photoCount: 1, frame }), null, 'one picture');
  assert.equal(nextChangeAt({ ...base, frame: null }), null);
});

test('state carries the forecast fields, and a refused alert says why', async (t) => {
  const state = await (await call('GET', '/api/state', { token: OWNER })).json();
  assert.ok('nextChangeAt' in state && 'batteryDaysLeft' in state);
  fakeApple(t, 403, '{"reason":"InvalidProviderToken"}');
  withPushKey();
  await registerPhone();
  const result = await (await call('POST', '/api/push/test', { token: OWNER })).json();
  assert.deepEqual(result, { configured: true, sent: 0, refused: 'InvalidProviderToken' });
});

// ------------------------------------------------------------------ frame Wi-Fi

test('a network added in the app reaches the frame once, then its password is wiped', async () => {
  const unhex = (h) => Buffer.from(h, 'hex').toString();
  let list = await (await call('GET', '/api/wifi', { token: OWNER })).json();
  assert.deepEqual(list.networks, []);

  assert.equal((await call('POST', '/api/wifi', { token: OWNER, body: { ssid: 'Mom & Dad', password: 'short' } })).status, 400);
  assert.equal((await call('POST', '/api/wifi', { token: OWNER, body: { ssid: '', password: 'longenough' } })).status, 400);
  list = await (await call('POST', '/api/wifi', { token: OWNER, body: { ssid: 'Mom & Dad', password: 'tulips 1962' } })).json();
  assert.deepEqual(list.networks, [{ ssid: 'Mom & Dad', onFrame: false }]);
  assert.ok(!JSON.stringify(list).includes('tulips'), 'the app never gets a password back');

  // The frame is told there is a new list, and collects it.
  let res = await frameCheckIn('usb=1&bat=1&chg=1&pct=90&wr=0&net=Home');
  assert.equal(res.headers.get('X-Wifi-Rev'), '1');
  assert.match(res.headers.get('X-Orientation'), /^(landscape|portrait)(-flip)?$/);
  assert.equal((await call('GET', '/api/frame/wifi', { token: OWNER })).status, 401, 'frame token only');
  res = await call('GET', '/api/frame/wifi', { token: FRAME });
  assert.equal(res.headers.get('X-Wifi-Rev'), '1');
  const [op, name, pass] = (await res.text()).trim().split(' ');
  assert.deepEqual([op, unhex(name), unhex(pass)], ['A', 'Mom & Dad', 'tulips 1962']);
  assert.equal(kv('wifi').adds[0].pass, 'tulips 1962', 'kept until the frame confirms');

  // The frame confirms: the password is gone from the server.
  await frameCheckIn('usb=1&bat=1&chg=1&pct=90&wr=1&net=Home');
  assert.equal(kv('wifi').adds[0].pass, null);
  assert.equal((await (await call('GET', '/api/frame/wifi', { token: FRAME })).text()).trim(), '');
  list = await (await call('GET', '/api/wifi', { token: OWNER })).json();
  assert.deepEqual(list, { current: 'Home', supported: true, networks: [{ ssid: 'Mom & Dad', onFrame: true }] });

  // Forgetting it is passed on the same way.
  list = await (await call('POST', '/api/wifi/remove', { token: OWNER, body: { ssid: 'Mom & Dad' } })).json();
  assert.deepEqual(list.networks, []);
  const line = (await (await call('GET', '/api/frame/wifi', { token: FRAME })).text()).trim().split(' ');
  assert.deepEqual([line[0], unhex(line[1])], ['D', 'Mom & Dad']);
  await frameCheckIn('usb=1&bat=1&chg=1&pct=90&wr=2&net=Home');
  assert.deepEqual(kv('wifi').removes, []);
});

test('only the owner can change the frame Wi-Fi', async () => {
  const { code } = await addPerson('Wifi Guest');
  assert.equal((await call('GET', '/api/wifi', { token: code })).status, 403);
  assert.equal((await call('POST', '/api/wifi', { token: code, body: { ssid: 'x', password: 'longenough' } })).status, 403);
});
