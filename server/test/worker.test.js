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
const { default: worker } = await import('../src/worker.js');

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
