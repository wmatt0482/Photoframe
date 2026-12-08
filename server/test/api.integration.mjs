// End-to-end check of the API against a running server (local `wrangler dev`
// or a deployment). Starts from whatever is in the database and cleans up the
// photos it adds. People it adds are revoked at the end (there is no delete).
//
//   node test/api.integration.mjs http://127.0.0.1:8787 dev-password dev-frame-token
//
// Every request carries a made-up CF-Connecting-IP so failed attempts land in
// throwaway buckets instead of the one the simulator and browser share
// (local dev honours the header; Cloudflare overwrites it). The sign-in limit
// and hash-storage steps only run against a local server.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FRAME_BYTES, INKS, pack, PANEL_W, PANEL_H } from '../public/epd.js';

const [base, password, token] = process.argv.slice(2);
const isLocal = /^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(base);
const runId = Math.floor(Math.random() * 0xffff).toString(16);
const ipFor = (n) => `2001:db8:${runId}::${n + 1}`; // 2001:db8::/32 is reserved for documentation
const testIp = { 'CF-Connecting-IP': ipFor(0) };
const user = { Authorization: `Bearer ${password}`, ...testIp };
const frameAuth = { Authorization: `Bearer ${token}`, ...testIp };
const bearer = (secret, ip = ipFor(0)) => ({ Authorization: `Bearer ${secret}`, 'CF-Connecting-IP': ip });
const addedPeople = [];
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const added = [];
let passed = 0;

async function step(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

const solidFrame = (inkIndex) => pack(new Uint8Array(PANEL_W * PANEL_H).fill(inkIndex));

async function upload(frame, preview = JPEG, headers = user) {
  const form = new FormData();
  form.append('frame', new Blob([frame]), 'frame.bin');
  form.append('preview', new Blob([preview]), 'preview.jpg');
  return fetch(`${base}/api/photos`, { method: 'POST', headers, body: form });
}

const postJson = (path, headers, body) => fetch(`${base}${path}`, {
  method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
});

const next = (have = '', extra = '') =>
  fetch(`${base}/api/frame/next?have=${have}&mv=4000&pct=80&rssi=-60&fw=test${extra}`, { headers: frameAuth });

const state = async () => (await fetch(`${base}/api/state`, { headers: user })).json();

try {
  await step('rejects missing and wrong credentials', async () => {
    assert.equal((await fetch(`${base}/api/state`, { headers: testIp })).status, 401);
    assert.equal((await fetch(`${base}/api/state`, { headers: bearer('nope') })).status, 401);
    assert.equal((await fetch(`${base}/api/frame/next`)).status, 401);
  });

  await step('the two secrets are not interchangeable', async () => {
    assert.equal((await fetch(`${base}/api/state`, { headers: frameAuth })).status, 401);
    assert.equal((await state()).me.role, 'owner');
    assert.equal((await fetch(`${base}/api/frame/next`, { headers: user })).status, 401);
  });

  await step('rejects malformed uploads', async () => {
    assert.equal((await upload(new Uint8Array(100))).status, 400);
    assert.equal((await upload(new Uint8Array(FRAME_BYTES).fill(0x44))).status, 400);
    assert.equal((await upload(solidFrame(1), new Uint8Array([1, 2, 3]))).status, 400);
  });

  let a, b;
  await step('accepts valid uploads', async () => {
    const ra = await upload(solidFrame(3));
    assert.equal(ra.status, 201);
    a = (await ra.json()).id;
    b = (await (await upload(solidFrame(4))).json()).id;
    added.push(a, b);
    const ids = (await state()).photos.map((p) => p.id);
    assert.ok(ids.includes(a) && ids.includes(b));
  });

  await step('serves the preview by id', async () => {
    const res = await fetch(`${base}/api/photos/${a}/preview`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), JPEG);
  });

  // Drain anything already waiting in this database so the order is known.
  let have = '';
  const seen = [];
  await step('new uploads reach the frame, oldest first, byte for byte', async () => {
    for (let i = 0; i < 600; i++) {
      const res = await next(have);
      if (res.status !== 200) break;
      have = res.headers.get('x-photo-id');
      const body = new Uint8Array(await res.arrayBuffer());
      assert.equal(body.length, FRAME_BYTES);
      if (have === a) assert.ok(body.every((v) => v === (INKS[3].code << 4 | INKS[3].code)));
      seen.push(have);
    }
    assert.ok(seen.indexOf(a) >= 0 && seen.indexOf(a) < seen.indexOf(b));
    assert.equal(have, b);
  });

  await step('answers 304 with a sleep time when nothing is new', async () => {
    const res = await next(have);
    assert.equal(res.status, 304);
    assert.ok(Number(res.headers.get('x-sleep-seconds')) >= 300);
  });

  await step('records the frame check-in', async () => {
    const s = await state();
    assert.equal(s.frame.batteryPct, 80);
    assert.equal(s.frame.batteryPresent, null);
    assert.equal(s.frame.charging, null);
    assert.equal(s.frame.showing, b);
    assert.equal(s.currentId, b);
  });

  await step('records the charging state from newer firmware', async () => {
    const wall = await next(have, '&usb=1&bat=1&chg=1');
    assert.equal(Number(wall.headers.get('x-sleep-seconds')), 30);
    let s = await state();
    assert.equal(s.frame.batteryPresent, true);
    assert.equal(s.frame.charging, 'charging');
    assert.equal(s.frame.onUsb, true);
    await next(have, '&usb=1&bat=0&chg=0');
    s = await state();
    assert.equal(s.frame.batteryPresent, false);
    assert.equal(s.frame.charging, 'no');
    await next(have);
  });

  await step('a button press advances to another picture', async () => {
    const res = await next(have, '&advance=1');
    assert.equal(res.status, 200);
    assert.notEqual(res.headers.get('x-photo-id'), have);
    have = res.headers.get('x-photo-id');
    await res.arrayBuffer();
  });

  await step('"show next" pins a picture for the next check-in', async () => {
    const target = have === a ? b : a;
    assert.equal((await fetch(`${base}/api/photos/${target}/next`, { method: 'POST', headers: user })).status, 200);
    assert.equal((await state()).nextId, target);
    const res = await next(have);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-photo-id'), target);
    await res.arrayBuffer();
    have = target;
    assert.equal((await state()).nextId, null);
  });

  await step('a frame holding a deleted picture gets a replacement', async () => {
    const res = await next('0'.repeat(32));
    assert.equal(res.status, 200);
    have = res.headers.get('x-photo-id');
    await res.arrayBuffer();
  });

  await step('validates and saves settings', async () => {
    const put = (body) => fetch(`${base}/api/settings`, {
      method: 'PUT', headers: { ...user, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const before = (await state()).settings;
    assert.equal((await put({ checkMinutes: 1 })).status, 400);
    assert.equal((await put({ orientation: 'sideways' })).status, 400);
    assert.equal((await put({ checkMinutes: 60 })).status, 200);
    assert.equal(Number((await next(have)).headers.get('x-sleep-seconds')), 3600);
    assert.equal((await put(before)).status, 200);
  });

  let person, code;
  await step('the owner adds a person and their invite code signs in as them', async () => {
    const res = await postJson('/api/people', user, { name: `Integration ${runId}-${Date.now()}` });
    assert.equal(res.status, 201);
    ({ person, code } = await res.json());
    addedPeople.push(person.id);
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const s = await (await fetch(`${base}/api/state`, { headers: bearer(code) })).json();
    assert.deepEqual(s.me, { role: 'person', name: person.name });
    const list = await (await fetch(`${base}/api/people`, { headers: user })).json();
    const listed = list.people.find((p) => p.id === person.id);
    assert.ok(listed && !listed.revoked && listed.lastUsedAt > 0);
    assert.ok(!JSON.stringify(list).includes(code));
  });

  await step('a person cannot manage people', async () => {
    const as = bearer(code);
    assert.equal((await fetch(`${base}/api/people`, { headers: as })).status, 403);
    assert.equal((await postJson('/api/people', as, { name: 'Nope' })).status, 403);
    assert.equal((await postJson(`/api/people/${person.id}/revoke`, as)).status, 403);
    assert.equal((await postJson(`/api/people/${person.id}/reissue`, as)).status, 403);
  });

  await step('photos record who added them', async () => {
    const res = await upload(solidFrame(5), JPEG, bearer(code));
    assert.equal(res.status, 201);
    const theirs = await res.json();
    added.push(theirs.id);
    assert.equal(theirs.addedBy, person.name);
    const photos = (await state()).photos;
    assert.equal(photos.find((p) => p.id === theirs.id).addedBy, person.name);
    assert.equal(photos.find((p) => p.id === a).addedBy, 'Owner');
    // A person can delete, too.
    assert.equal((await fetch(`${base}/api/photos/${theirs.id}`, { method: 'DELETE', headers: bearer(code) })).status, 200);
    added.splice(added.indexOf(theirs.id), 1);
  });

  if (isLocal) {
    await step('the database holds only a hash of the code', async () => {
      const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'photoframe', '--local', '--json', '--command',
        `SELECT * FROM people WHERE id = '${person.id}'`], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' });
      const row = JSON.parse(out)[0].results[0];
      assert.match(row.code_hash, /^[0-9a-f]{64}$/);
      const bare = code.replaceAll('-', '');
      assert.ok(!out.includes(bare) && !out.includes(code));
    });
  }

  await step('revoking stops the code; reissuing replaces it', async () => {
    const r = await postJson(`/api/people/${person.id}/revoke`, user);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).person.revoked, true);
    assert.equal((await fetch(`${base}/api/state`, { headers: bearer(code) })).status, 401);
    const again = await (await postJson(`/api/people/${person.id}/reissue`, user)).json();
    assert.equal(again.person.revoked, false);
    assert.notEqual(again.code, code);
    assert.equal((await fetch(`${base}/api/state`, { headers: bearer(again.code) })).status, 200);
    assert.equal((await fetch(`${base}/api/state`, { headers: bearer(code) })).status, 401);
    code = again.code;
  });

  if (isLocal) {
    await step('ten failed sign-ins lock out that IP only, never the frame', async () => {
      const bad = ipFor(1);
      for (let i = 1; i < 10; i++) {
        assert.equal((await fetch(`${base}/api/state`, { headers: bearer(`wrong-${i}`, bad) })).status, 401);
      }
      const tenth = await fetch(`${base}/api/state`, { headers: bearer('wrong-10', bad) });
      assert.equal(tenth.status, 429);
      assert.equal(tenth.headers.get('retry-after'), '900');
      assert.equal((await tenth.json()).error, 'Too many attempts. Try again in 15 minutes.');
      // Locked even with the right password or code ...
      assert.equal((await fetch(`${base}/api/state`, { headers: bearer(password, bad) })).status, 429);
      assert.equal((await fetch(`${base}/api/state`, { headers: bearer(code, bad) })).status, 429);
      // ... but other IPs are fine ...
      assert.equal((await fetch(`${base}/api/state`, { headers: bearer(password, ipFor(2)) })).status, 200);
      assert.equal((await fetch(`${base}/api/state`, { headers: bearer(code, ipFor(2)) })).status, 200);
      // ... and the frame behind the locked IP still gets its picture.
      const frame = await fetch(`${base}/api/frame/next?have=${have}&fw=test`, { headers: bearer(token, bad) });
      assert.ok([200, 304].includes(frame.status), `frame got ${frame.status}`);
      await frame.arrayBuffer();
    });
  }

  await step('deletes photos', async () => {
    for (const id of added.splice(0)) {
      assert.equal((await fetch(`${base}/api/photos/${id}`, { method: 'DELETE', headers: user })).status, 200);
    }
    assert.equal((await fetch(`${base}/api/photos/${a}`, { method: 'DELETE', headers: user })).status, 404);
    assert.equal((await fetch(`${base}/api/photos/${a}/preview`)).status, 404);
  });

  console.log(`\n${passed} steps passed`);
} finally {
  for (const id of added) await fetch(`${base}/api/photos/${id}`, { method: 'DELETE', headers: user });
  for (const id of addedPeople) await postJson(`/api/people/${id}/revoke`, user);
}
