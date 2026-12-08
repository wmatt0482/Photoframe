// Photoframe server: stores pictures already encoded for the panel and hands
// them to the frame when it wakes up. It also serves the web page, which the
// build step bundles from ./public into assets.generated.js.

import { FRAME_BYTES, isValidFrame } from '../public/epd.js';
import { pushConfigured, sendPush } from './push.js';
import { ASSETS } from './assets.generated.js';

const MAX_PHOTOS = 500;
const MAX_PREVIEW_BYTES = 400_000;
const MAX_CAPTION = 200;
const MIN_SLEEP_S = 5 * 60;
const MAX_SLEEP_S = 24 * 60 * 60;
// On wall power there is no battery to save, so the frame checks in this often.
const WALL_SLEEP_S = 30;

// Battery history: a row when something changes, or this often.
const LOG_EVERY_MS = 10 * 60 * 1000;
const LOG_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
// "Plug it in" alerts.
const LOW_PCT = 15;               // alert at or below this, on battery
const LOW_CLEAR_PCT = 25;         // ready to alert again once back above this
const OFFLINE_LOW_PCT = 20;       // "was low" for the offline alert
const OFFLINE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

// Invite codes: 12 characters from an alphabet without look-alikes (no 0/O,
// 1/I/L, U), shown as XXXX-XXXX-XXXX. That is about 59 bits, far beyond what
// the sign-in limit below lets anyone guess.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
const CODE_LENGTH = 12;
const MAX_NAME = 40;
const MAX_PEOPLE = 100;
const OWNER_NAME = 'Owner';
// last_used_at is only rewritten when it is older than this, so a person's
// ordinary requests do not each cost a database write.
const LAST_USED_RESOLUTION_MS = 60 * 60_000;

// Sign-in limit: this many failed attempts from one IP within the window
// locks that IP out (even with a correct credential) until the window ends.
const AUTH_MAX_FAILURES = 10;
const AUTH_WINDOW_MS = 15 * 60_000;

const DEFAULT_SETTINGS = {
  orientation: 'landscape', // 'landscape' | 'portrait'
  flip: false,              // rotate a further 180 degrees
  checkMinutes: 30,         // how often the frame wakes to look for new pictures
  rotateMinutes: 24 * 60,   // how often it moves on when nothing is new; 0 = never
  order: 'sequential',      // 'sequential' | 'shuffle'
};

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message, ...err.extra }, err.status, err.headers);
      console.error(err);
      return json({ error: 'internal error' }, 500);
    }
  },

  // Cron trigger: the frame cannot report that it has gone silent, so look.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkOffline(env, Date.now()));
  },
};

async function route(request, env) {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method;

  if (!pathname.startsWith('/api/')) return serveAsset(request, pathname);

  // Previews are fetched by <img> tags, which cannot send an Authorization
  // header. They are protected by the photo id, 128 random bits.
  const preview = pathname.match(/^\/api\/photos\/([0-9a-f]{32})\/preview$/);
  if (preview && method === 'GET') return getPreview(env, preview[1]);

  // The frame's endpoint is deliberately outside the sign-in limit: the frame
  // usually shares a home IP with phones, and someone mistyping a password
  // must never lock the frame out. FRAME_TOKEN is long and random instead.
  if (pathname === '/api/frame/next' && method === 'GET') {
    await requireSecret(request, env.FRAME_TOKEN, 'FRAME_TOKEN');
    return frameNext(env, url.searchParams);
  }
  if (pathname === '/api/frame/wifi' && method === 'GET') {
    await requireSecret(request, env.FRAME_TOKEN, 'FRAME_TOKEN');
    return frameWifi(env);
  }

  const who = await authenticate(request, env);

  if (pathname === '/api/state' && method === 'GET') return json(await getState(env, who));
  if (pathname === '/api/settings' && method === 'PUT') return putSettings(env, request);
  if (pathname === '/api/battery' && method === 'GET') return json(await batteryHistory(env, url.searchParams));
  if (pathname === '/api/push/devices' && method === 'POST') return registerPushDevice(env, request);
  const pushDevice = pathname.match(/^\/api\/push\/devices\/([0-9a-f]{64,200})$/);
  if (pushDevice && method === 'DELETE') {
    await env.DB.prepare('DELETE FROM push_devices WHERE token = ?').bind(pushDevice[1]).run();
    return json({});
  }
  if (pathname === '/api/push/test' && method === 'POST') {
    return json(await sendPush(env, Date.now(), { title: 'Photoframe', body: 'Battery alerts are working.' }));
  }
  if (pathname === '/api/photos' && method === 'POST') return postPhoto(env, request, who);

  // The frame's Wi-Fi networks: the owner only.
  if (pathname === '/api/wifi' || pathname === '/api/wifi/remove') {
    if (who.role !== 'owner') throw new HttpError(403, 'Only the owner can change the frame\'s Wi-Fi.');
    if (pathname === '/api/wifi' && method === 'GET') return json(await listWifi(env));
    if (pathname === '/api/wifi' && method === 'POST') return addWifi(env, request);
    if (pathname === '/api/wifi/remove' && method === 'POST') return removeWifi(env, request);
  }

  // People and their invite codes: the owner only.
  if (pathname === '/api/people' || pathname.startsWith('/api/people/')) {
    if (who.role !== 'owner') throw new HttpError(403, 'Only the owner can manage people.');
    if (pathname === '/api/people' && method === 'GET') return json(await listPeople(env));
    if (pathname === '/api/people' && method === 'POST') return addPerson(env, request);
    const person = pathname.match(/^\/api\/people\/([0-9a-f]{32})\/(revoke|reissue)$/);
    if (person && method === 'POST') return person[2] === 'revoke' ? revokePerson(env, person[1]) : reissueCode(env, person[1]);
  }

  const photo = pathname.match(/^\/api\/photos\/([0-9a-f]{32})(\/next)?$/);
  if (photo && !photo[2] && method === 'DELETE') return deletePhoto(env, photo[1]);
  if (photo && photo[2] && method === 'POST') return pinNext(env, photo[1]);

  return json({ error: 'not found' }, 404);
}

function serveAsset(request, pathname) {
  const asset = ASSETS[pathname === '/' ? '/index.html' : pathname];
  if (!asset || !['GET', 'HEAD'].includes(request.method)) return json({ error: 'not found' }, 404);
  const headers = {
    'Content-Type': asset.type,
    'ETag': asset.etag,
    // Always revalidate so a new deploy shows up on the next page load.
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  };
  if (request.headers.get('If-None-Match') === asset.etag) return new Response(null, { status: 304, headers });
  return new Response(request.method === 'HEAD' ? null : asset.body, { headers });
}

// ---------------------------------------------------------------- web app API

async function getState(env, who) {
  const now = Date.now();
  const [photos, settings, frame, currentId, nextId, lastChangeAt, battery] = await Promise.all([
    env.DB.prepare(
      'SELECT id, created_at, caption, source, shown_count, last_shown_at, added_by FROM photos ORDER BY created_at DESC',
    ).all(),
    getSettings(env),
    kvGet(env, 'frame_status'),
    kvGet(env, 'current_id'),
    kvGet(env, 'next_id'),
    kvGet(env, 'last_change_at'),
    env.DB.prepare('SELECT t, pct, state FROM battery_log WHERE t >= ? ORDER BY t')
      .bind(now - FORECAST_LOOKBACK_MS).all().catch(() => ({ results: [] })),
  ]);
  const waiting = photos.results.some((p) => p.shown_count === 0 && p.id !== currentId);
  return {
    // When the picture should next change, as a time; null when it will not.
    nextChangeAt: nextChangeAt({
      settings, frame, lastChangeAt: lastChangeAt ?? 0, photoCount: photos.results.length,
      soon: Boolean(nextId) || waiting,
    }),
    // Days until the battery reaches the "plug it in" level; null when unknown.
    batteryDaysLeft: frame && frame.onUsb === false ? batteryDaysLeft(battery.results) : null,
    // Who is signed in, so the clients know whether to offer "People".
    me: { role: who.role, name: who.name },
    // Whether this server can send battery alerts at all.
    alerts: { configured: pushConfigured(env) },
    settings,
    frame: frame ?? null,
    currentId: currentId ?? null,
    nextId: nextId ?? null,
    photos: photos.results.map((p) => ({
      id: p.id,
      createdAt: p.created_at,
      caption: p.caption,
      source: p.source,
      shownCount: p.shown_count,
      lastShownAt: p.last_shown_at,
      addedBy: p.added_by ?? null,
    })),
  };
}

async function putSettings(env, request) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') throw new HttpError(400, 'expected a JSON object');
  const settings = { ...(await getSettings(env)) };

  if ('orientation' in body) {
    if (!['landscape', 'portrait'].includes(body.orientation)) throw new HttpError(400, 'bad orientation');
    settings.orientation = body.orientation;
  }
  if ('flip' in body) settings.flip = Boolean(body.flip);
  if ('order' in body) {
    if (!['sequential', 'shuffle'].includes(body.order)) throw new HttpError(400, 'bad order');
    settings.order = body.order;
  }
  if ('checkMinutes' in body) settings.checkMinutes = intInRange(body.checkMinutes, 5, 24 * 60, 'checkMinutes');
  if ('rotateMinutes' in body) settings.rotateMinutes = intInRange(body.rotateMinutes, 0, 30 * 24 * 60, 'rotateMinutes');

  await kvPut(env, 'settings', settings);
  return json(settings);
}

async function postPhoto(env, request, who) {
  const form = await request.formData().catch(() => null);
  if (!form) throw new HttpError(400, 'expected multipart form data');
  const frameFile = form.get('frame');
  const previewFile = form.get('preview');
  if (!(frameFile instanceof File) || !(previewFile instanceof File)) {
    throw new HttpError(400, 'frame and preview files are required');
  }
  if (frameFile.size !== FRAME_BYTES) throw new HttpError(400, `frame must be exactly ${FRAME_BYTES} bytes`);
  if (previewFile.size === 0 || previewFile.size > MAX_PREVIEW_BYTES) throw new HttpError(400, 'preview is too large');

  const frame = new Uint8Array(await frameFile.arrayBuffer());
  if (!isValidFrame(frame)) throw new HttpError(400, 'frame contains values the panel cannot display');
  const preview = new Uint8Array(await previewFile.arrayBuffer());
  if (!(preview[0] === 0xff && preview[1] === 0xd8)) throw new HttpError(400, 'preview must be a JPEG');

  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM photos').first();
  if (n >= MAX_PHOTOS) throw new HttpError(409, `library is full (${MAX_PHOTOS} photos); delete some first`);

  const id = randomId();
  const caption = String(form.get('caption') ?? '').slice(0, MAX_CAPTION);
  const createdAt = Date.now();
  await env.DB.prepare(
    'INSERT INTO photos (id, created_at, caption, source, frame, preview, added_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(id, createdAt, caption, 'web', frame.buffer, preview.buffer, who.name).run();

  return json({ id, createdAt, caption, addedBy: who.name }, 201);
}

async function getPreview(env, id) {
  const row = await env.DB.prepare('SELECT preview FROM photos WHERE id = ?').bind(id).first();
  if (!row) return json({ error: 'not found' }, 404);
  return new Response(blobBytes(row.preview), {
    headers: {
      'Content-Type': 'image/jpeg',
      'Cache-Control': 'private, max-age=31536000, immutable',
    },
  });
}

async function deletePhoto(env, id) {
  const result = await env.DB.prepare('DELETE FROM photos WHERE id = ?').bind(id).run();
  if (result.meta.changes === 0) throw new HttpError(404, 'not found');
  if ((await kvGet(env, 'next_id')) === id) await kvDelete(env, 'next_id');
  return json({ ok: true });
}

async function pinNext(env, id) {
  const row = await env.DB.prepare('SELECT id FROM photos WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'not found');
  await kvPut(env, 'next_id', id);
  return json({ ok: true, nextId: id });
}

// ------------------------------------------------------- people (owner only)

const PERSON_COLUMNS = 'id, name, created_at, code_created_at, last_used_at, revoked';

function personJson(row) {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    codeCreatedAt: row.code_created_at,
    lastUsedAt: row.last_used_at ?? null,
    revoked: Boolean(row.revoked),
  };
}

async function listPeople(env) {
  const { results } = await env.DB.prepare(
    `SELECT ${PERSON_COLUMNS} FROM people ORDER BY revoked ASC, name COLLATE NOCASE ASC`,
  ).all();
  return { people: results.map(personJson) };
}

// Creates a person and returns their code. This response is the only time
// the code exists in plain text; the database keeps its hash.
async function addPerson(env, request) {
  const body = await request.json().catch(() => null);
  const name = cleanName(body?.name);
  if (name.toLowerCase() === OWNER_NAME.toLowerCase()) throw new HttpError(400, `"${OWNER_NAME}" is reserved; pick another name`);
  const [taken, { n }] = await Promise.all([
    env.DB.prepare('SELECT 1 AS x FROM people WHERE name = ? COLLATE NOCASE').bind(name).first(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM people').first(),
  ]);
  if (taken) throw new HttpError(409, `There is already someone called ${name}. Use "New code" to give them a new one.`);
  if (n >= MAX_PEOPLE) throw new HttpError(409, `That is the most people allowed (${MAX_PEOPLE})`);

  const code = newCode();
  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO people (id, name, code_hash, created_at, code_created_at) VALUES (?, ?, ?, ?, ?) RETURNING ${PERSON_COLUMNS}`,
  ).bind(randomId(), name, await sha256Hex(code), now, now).first();
  return json({ person: personJson(row), code: formatCode(code) }, 201);
}

// "Reset password": a new code for the same person; the old one stops working
// at once. Also re-enables a revoked person.
async function reissueCode(env, id) {
  const code = newCode();
  const row = await env.DB.prepare(
    `UPDATE people SET code_hash = ?, code_created_at = ?, revoked = 0, last_used_at = NULL WHERE id = ? RETURNING ${PERSON_COLUMNS}`,
  ).bind(await sha256Hex(code), Date.now(), id).first();
  if (!row) throw new HttpError(404, 'not found');
  return json({ person: personJson(row), code: formatCode(code) });
}

async function revokePerson(env, id) {
  const row = await env.DB.prepare(`UPDATE people SET revoked = 1 WHERE id = ? RETURNING ${PERSON_COLUMNS}`).bind(id).first();
  if (!row) throw new HttpError(404, 'not found');
  return json({ person: personJson(row) });
}

function cleanName(value) {
  const name = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if (!name) throw new HttpError(400, 'name is required');
  if (name.length > MAX_NAME) throw new HttpError(400, `name must be at most ${MAX_NAME} characters`);
  return name;
}

// ------------------------------------------------------------------ frame API

// Called by the frame each time it wakes. Replies with one of:
//   200 + 192,000 bytes   paint this
//   304                   keep what you are showing
//   204                   nothing has been uploaded yet
// X-Sleep-Seconds always says how long to sleep before asking again.
async function frameNext(env, params) {
  const now = Date.now();
  const have = /^[0-9a-f]{32}$/.test(params.get('have') ?? '') ? params.get('have') : null;
  const advance = params.get('advance') === '1';
  const settings = await getSettings(env);
  const onUsb = params.get('usb') === '1';
  const sleepSeconds = onUsb ? WALL_SLEEP_S : clamp(settings.checkMinutes * 60, MIN_SLEEP_S, MAX_SLEEP_S);
  const batteryPct = numberOrNull(params.get('pct'));
  const charging = { 0: 'no', 1: 'charging', 2: 'full' }[params.get('chg')] ?? null;
  const previous = await kvGet(env, 'frame_status');
  const charge = chargeProgress(previous, now, charging, batteryPct);
  const hasBattery = params.get('bat') !== '0' && batteryPct !== null && batteryPct >= 0;
  const powerState = charging === 'charging' ? 'charging' : charging === 'full' ? 'full' : onUsb ? 'usb' : 'battery';
  const last = previous?.logged;
  const log = hasBattery && (!last || last.pct !== batteryPct || last.state !== powerState || now - last.at >= LOG_EVERY_MS);

  const lastChangeAt = (await kvGet(env, 'last_change_at')) ?? 0;
  const chosen = await chooseNext(env, { have, advance, settings, now, lastChangeAt });

  await kvPut(env, 'frame_status', {
    seenAt: now,
    batteryMv: numberOrNull(params.get('mv')),
    batteryPct,
    onUsb,
    // Firmware 2 and later; null from older firmware.
    batteryPresent: params.has('bat') ? params.get('bat') === '1' : null,
    charging,
    // Where this charge started, and the estimate worked out from it.
    chargeSince: charge.since,
    chargeMinutesLeft: charge.minutesLeft,
    // The last reading written to the history.
    logged: log ? { at: now, pct: batteryPct, state: powerState } : last ?? null,
    rssi: numberOrNull(params.get('rssi')),
    // Firmware 4 and later: the network it is on, and the Wi-Fi list it holds.
    network: params.has('net') ? params.get('net').slice(0, 32) : null,
    wifiRev: params.has('wr') ? Number(params.get('wr')) || 0 : null,
    firmware: (params.get('fw') ?? '').slice(0, 16),
    showing: chosen ? chosen.id : have,
  });

  // Neither the history nor an alert may ever stop the frame getting its picture.
  try {
    if (log) {
      await env.DB.batch([
        env.DB.prepare('INSERT OR REPLACE INTO battery_log (t, pct, mv, state) VALUES (?, ?, ?, ?)')
          .bind(now, Math.round(batteryPct), numberOrNull(params.get('mv')), powerState),
        env.DB.prepare('DELETE FROM battery_log WHERE t < ?').bind(now - LOG_KEEP_MS),
      ]);
    }
    await lowBatteryAlert(env, now, { hasBattery, onUsb, batteryPct });
  } catch (err) {
    console.error(err);
  }

  const headers = { 'X-Sleep-Seconds': String(sleepSeconds), 'Cache-Control': 'no-store' };
  // So the frame can draw its own Wi-Fi setup screen the right way up.
  headers['X-Orientation'] = `${settings.orientation}${settings.flip ? '-flip' : ''}`;
  try {
    const wifiRev = await wifiCheckIn(env, params);
    if (wifiRev) headers['X-Wifi-Rev'] = String(wifiRev);
  } catch (err) {
    console.error('wifi list failed', err);
  }

  if (!chosen) {
    const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM photos').first();
    return new Response(null, { status: n === 0 ? 204 : 304, headers });
  }

  await env.DB.batch([
    env.DB.prepare('UPDATE photos SET shown_count = shown_count + 1, last_shown_at = ? WHERE id = ?').bind(now, chosen.id),
    env.DB.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind('current_id', JSON.stringify(chosen.id)),
    env.DB.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind('last_change_at', JSON.stringify(now)),
  ]);

  const frame = blobBytes(chosen.frame);
  return new Response(frame, {
    headers: {
      ...headers,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(frame.byteLength),
      'X-Photo-Id': chosen.id,
    },
  });
}

// Priority: a picture the user pinned as "show next", then anything never
// shown (oldest upload first), then the regular rotation when it is due.
async function chooseNext(env, { have, advance, settings, now, lastChangeAt }) {
  const db = env.DB;
  const notHave = have ?? '';

  const pinned = await kvGet(env, 'next_id');
  if (pinned) {
    await kvDelete(env, 'next_id');
    const row = await db.prepare('SELECT id, frame FROM photos WHERE id = ?').bind(pinned).first();
    if (row && row.id !== have) return row;
  }

  const unseen = await db.prepare(
    'SELECT id, frame FROM photos WHERE shown_count = 0 AND id != ? ORDER BY created_at ASC LIMIT 1',
  ).bind(notHave).first();
  if (unseen) return unseen;

  // The frame lost its picture (first boot, or it was deleted): send something.
  const haveExists = have && (await db.prepare('SELECT 1 AS x FROM photos WHERE id = ?').bind(have).first());

  // The frame's timer drifts a little, so allow a minute of slack.
  const rotationDue = settings.rotateMinutes > 0 && now - lastChangeAt >= settings.rotateMinutes * 60_000 - 60_000;
  if (!advance && !rotationDue && haveExists) return null;

  const orderBy = settings.order === 'shuffle' ? 'RANDOM()' : 'last_shown_at ASC, created_at ASC';
  return db.prepare(`SELECT id, frame FROM photos WHERE id != ? ORDER BY ${orderBy} LIMIT 1`).bind(notHave).first();
}

// -------------------------------------------------------------------- helpers

class HttpError extends Error {
  constructor(status, message, { headers = {}, extra = {} } = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
    this.extra = extra;
  }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}

function bearer(request) {
  const header = request.headers.get('Authorization') ?? '';
  return header.startsWith('Bearer ') ? header.slice(7) : '';
}

function requireConfigured(secret, name) {
  // Fail closed: an unset secret must never mean "no password".
  if (!secret || secret.length < 8) throw new HttpError(500, `server is missing the ${name} secret (8+ characters)`);
}

async function requireSecret(request, secret, name) {
  requireConfigured(secret, name);
  if (!(await safeEqual(bearer(request), secret))) throw new HttpError(401, 'unauthorized');
}

// Works out who is asking: the owner (UPLOAD_PASSWORD) or a person with an
// invite code. Failed attempts are counted per client IP; an IP over the
// limit gets 429 for every credential until its window ends, so guessing
// cannot continue during a lockout. A request with a valid credential costs
// one indexed read for the limit and no writes (a person's last-used time is
// written at most hourly). Successes do not clear the count, so someone with
// a valid code cannot reset it while guessing the owner password.
async function authenticate(request, env) {
  requireConfigured(env.UPLOAD_PASSWORD, 'UPLOAD_PASSWORD');
  const given = bearer(request);
  if (!given) throw new HttpError(401, 'unauthorized'); // nothing guessed, nothing counted

  // Cloudflare always sets CF-Connecting-IP in production (and overwrites any
  // value a client sends). Local dev may not; those requests share a bucket.
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const now = Date.now();
  const code = normalizeCode(given);

  const statements = [env.DB.prepare('SELECT count, window_start FROM auth_failures WHERE ip = ?').bind(ip)];
  if (code) {
    statements.push(env.DB.prepare('SELECT id, name, last_used_at FROM people WHERE code_hash = ? AND revoked = 0')
      .bind(await sha256Hex(code)));
  }
  const [failures, people] = await env.DB.batch(statements);

  const failure = failures.results[0];
  if (failure && failure.count >= AUTH_MAX_FAILURES && now - failure.window_start < AUTH_WINDOW_MS) {
    throw tooManyAttempts(failure.window_start + AUTH_WINDOW_MS - now);
  }

  if (await safeEqual(given, env.UPLOAD_PASSWORD)) return { role: 'owner', name: OWNER_NAME };

  const person = people?.results[0];
  if (person) {
    if (!person.last_used_at || now - person.last_used_at >= LAST_USED_RESOLUTION_MS) {
      await env.DB.prepare('UPDATE people SET last_used_at = ? WHERE id = ?').bind(now, person.id).run();
    }
    return { role: 'person', id: person.id, name: person.name };
  }

  // Count the failure. A fresh window starts when the old one has run out;
  // the failure that reaches the limit restarts the window, so the lockout
  // lasts the full window from then. Expired rows are pruned on the way.
  const [counted] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO auth_failures (ip, count, window_start) VALUES (?1, 1, ?2)
       ON CONFLICT(ip) DO UPDATE SET
         count = CASE WHEN window_start <= ?2 - ?3 THEN 1 ELSE count + 1 END,
         window_start = CASE WHEN window_start <= ?2 - ?3 OR count + 1 >= ?4 THEN ?2 ELSE window_start END
       RETURNING count, window_start`,
    ).bind(ip, now, AUTH_WINDOW_MS, AUTH_MAX_FAILURES),
    env.DB.prepare('DELETE FROM auth_failures WHERE window_start <= ? AND ip != ?').bind(now - AUTH_WINDOW_MS, ip),
  ]);
  if (counted.results[0].count >= AUTH_MAX_FAILURES) throw tooManyAttempts(AUTH_WINDOW_MS);
  throw new HttpError(401, 'unauthorized');
}

function tooManyAttempts(ms) {
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  const minutes = Math.ceil(seconds / 60);
  return new HttpError(429, `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`, {
    headers: { 'Retry-After': String(seconds) },
    extra: { retryAfter: seconds },
  });
}

// What a person types may have spaces, dashes or lower case. Returns the bare
// 12-character code, or null if it cannot be an invite code.
function normalizeCode(text) {
  const bare = text.toUpperCase().replace(/[\s-]/g, '');
  return bare.length === CODE_LENGTH && [...bare].every((c) => CODE_ALPHABET.includes(c)) ? bare : null;
}

function newCode() {
  // Rejection sampling keeps every character equally likely.
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let code = '';
  while (code.length < CODE_LENGTH) {
    for (const b of crypto.getRandomValues(new Uint8Array(CODE_LENGTH * 2))) {
      if (b < limit && code.length < CODE_LENGTH) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
    }
  }
  return code;
}

function formatCode(code) {
  return code.match(/.{4}/g).join('-');
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Compares digests so timing does not reveal how much of the secret matched.
async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function getSettings(env) {
  return { ...DEFAULT_SETTINGS, ...((await kvGet(env, 'settings')) ?? {}) };
}

// ------------------------------------------------------------ frame Wi-Fi
//
// Networks added from the app wait here until the frame collects them at a
// check-in. Stored as { rev, adds: [{ ssid, pass, rev }], removes: [ssid] }.
// Once the frame reports the same rev, the passwords and removals are wiped:
// the server then only remembers the names.

const WIFI_MAX = 6;
const hex = (text) => [...new TextEncoder().encode(text)].map((b) => b.toString(16).padStart(2, '0')).join('');
const getWifi = async (env) => (await kvGet(env, 'wifi')) ?? { rev: 0, adds: [], removes: [] };

// Returns the list's revision for the frame, wiping secrets it has confirmed.
async function wifiCheckIn(env, params) {
  const wifi = await getWifi(env);
  const has = Number(params.get('wr')) || 0;
  if (wifi.rev > 0 && has === wifi.rev && (wifi.removes.length || wifi.adds.some((n) => n.pass !== null))) {
    wifi.adds.forEach((n) => { n.pass = null; });
    wifi.removes = [];
    await kvPut(env, 'wifi', wifi);
  }
  return wifi.rev;
}

// What the frame downloads: one line per change, values in hex so any network
// name survives. "A <name> <password>" adds, "D <name>" forgets.
async function frameWifi(env) {
  const wifi = await getWifi(env);
  const lines = [
    ...wifi.removes.map((ssid) => `D ${hex(ssid)}`),
    ...wifi.adds.filter((n) => n.pass !== null).map((n) => `A ${hex(n.ssid)} ${hex(n.pass) || '-'}`),
  ];
  return new Response(lines.join('\n') + '\n', {
    headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', 'X-Wifi-Rev': String(wifi.rev) },
  });
}

async function listWifi(env) {
  const [wifi, frame] = await Promise.all([getWifi(env), kvGet(env, 'frame_status')]);
  const frameRev = frame?.wifiRev ?? null;
  return {
    // The network the frame last checked in from; null before firmware 4.
    current: frame?.network ?? null,
    // False until the frame runs firmware that can collect networks.
    supported: frameRev !== null,
    networks: wifi.adds.map((n) => ({ ssid: n.ssid, onFrame: frameRev !== null && frameRev >= n.rev })),
  };
}

function wifiName(body) {
  const ssid = typeof body?.ssid === 'string' ? body.ssid : '';
  const bytes = new TextEncoder().encode(ssid).length;
  if (bytes < 1 || bytes > 32) throw new HttpError(400, 'A network name is 1 to 32 characters.');
  return ssid;
}

async function addWifi(env, request) {
  const body = await request.json().catch(() => null);
  const ssid = wifiName(body);
  const pass = typeof body.password === 'string' ? body.password : '';
  if (pass !== '' && !/^[\x20-\x7e]{8,63}$/.test(pass)) {
    throw new HttpError(400, 'A Wi-Fi password is 8 to 63 characters. Leave it empty for an open network.');
  }
  const wifi = await getWifi(env);
  const others = wifi.adds.filter((n) => n.ssid !== ssid);
  if (others.length >= WIFI_MAX) throw new HttpError(400, `The frame remembers up to ${WIFI_MAX} networks. Remove one first.`);
  wifi.rev += 1;
  wifi.adds = [...others, { ssid, pass, rev: wifi.rev }];
  wifi.removes = wifi.removes.filter((name) => name !== ssid);
  await kvPut(env, 'wifi', wifi);
  return json(await listWifi(env));
}

async function removeWifi(env, request) {
  const ssid = wifiName(await request.json().catch(() => null));
  const wifi = await getWifi(env);
  wifi.rev += 1;
  wifi.adds = wifi.adds.filter((n) => n.ssid !== ssid);
  if (!wifi.removes.includes(ssid)) wifi.removes.push(ssid);
  await kvPut(env, 'wifi', wifi);
  return json(await listWifi(env));
}

// ---------------------------------------------------- battery history, alerts

const FORECAST_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;
const FORECAST_MIN_SPAN_MS = 12 * 60 * 60 * 1000;   // too little history says nothing
const FORECAST_MIN_DROP = 2;                        // percent

// How long the battery will last, from how fast it has fallen since it was
// last unplugged. Counts down to LOW_PCT, where the "plug it in" alert fires.
export function batteryDaysLeft(points) {
  if (!points.length || points[points.length - 1].state !== 'battery') return null;
  let first = points.length - 1;
  while (first > 0 && points[first - 1].state === 'battery') first--;
  const a = points[first], b = points[points.length - 1];
  const span = b.t - a.t, drop = a.pct - b.pct;
  if (span < FORECAST_MIN_SPAN_MS || drop < FORECAST_MIN_DROP) return null;
  const perDay = drop / (span / 86_400_000);
  return Math.round((Math.max(0, b.pct - LOW_PCT) / perDay) * 10) / 10;
}

// The frame only changes its picture when it checks in, so the next change is
// the first check-in at or after the moment a change falls due.
export function nextChangeAt({ settings, frame, lastChangeAt, photoCount, soon }) {
  if (!frame || !frame.seenAt || photoCount === 0) return null;
  const every = (frame.onUsb ? WALL_SLEEP_S : clamp(settings.checkMinutes * 60, MIN_SLEEP_S, MAX_SLEEP_S)) * 1000;
  const nextCheck = frame.seenAt + every;
  if (soon) return nextCheck;
  if (!(settings.rotateMinutes > 0) || photoCount < 2) return null;
  const due = lastChangeAt + settings.rotateMinutes * 60_000 - 60_000;
  return due <= nextCheck ? nextCheck : nextCheck + Math.ceil((due - nextCheck) / every) * every;
}

async function batteryHistory(env, params) {
  const days = clamp(Number(params.get('days')) || 7, 1, 30);
  const { results } = await env.DB.prepare('SELECT t, pct, state FROM battery_log WHERE t >= ? ORDER BY t')
    .bind(Date.now() - days * 24 * 60 * 60 * 1000).all();
  return { days, points: results };
}

async function registerPushDevice(env, request) {
  const body = await request.json().catch(() => null);
  if (!body || !/^[0-9a-f]{64,200}$/.test(body.token ?? '')) throw new HttpError(400, 'bad token');
  await env.DB.prepare(
    'INSERT INTO push_devices (token, sandbox, created_at) VALUES (?, ?, ?) ON CONFLICT(token) DO UPDATE SET sandbox = excluded.sandbox',
  ).bind(body.token, body.sandbox ? 1 : 0, Date.now()).run();
  return json({ configured: pushConfigured(env) });
}

// One alert each time the battery runs low; armed again after a charge.
// A check-in also means the frame is not offline, so that alert is re-armed.
async function lowBatteryAlert(env, now, { hasBattery, onUsb, batteryPct }) {
  const state = (await kvGet(env, 'alert_state')) ?? {};
  const next = { lowSent: Boolean(state.lowSent), offlineSent: false };
  if (hasBattery && !onUsb && batteryPct <= LOW_PCT) {
    if (!next.lowSent) {
      const { sent } = await sendPush(env, now, {
        title: 'Photoframe battery is low',
        body: `The battery is at ${Math.round(batteryPct)}%. Plug the frame in.`,
      });
      // Not marked as sent if no phone got it, so turning alerts on later still tells you.
      next.lowSent = sent > 0;
    }
  } else if (onUsb || !hasBattery || batteryPct >= LOW_CLEAR_PCT) {
    next.lowSent = false;
  }
  if (next.lowSent !== Boolean(state.lowSent) || state.offlineSent) await kvPut(env, 'alert_state', next);
}

// Run on a timer: the frame went quiet with a low battery and has stayed quiet.
async function checkOffline(env, now) {
  const frame = await kvGet(env, 'frame_status');
  if (!frame || frame.batteryPresent === false || frame.onUsb) return;
  if (frame.batteryPct === null || frame.batteryPct < 0 || frame.batteryPct > OFFLINE_LOW_PCT) return;
  if (now - frame.seenAt < OFFLINE_AFTER_MS) return;
  const state = (await kvGet(env, 'alert_state')) ?? {};
  if (state.offlineSent) return;
  const days = Math.floor((now - frame.seenAt) / (24 * 60 * 60 * 1000));
  const { sent } = await sendPush(env, now, {
    title: 'Photoframe is offline',
    body: `No check-in for ${days} days, and the battery was at ${Math.round(frame.batteryPct)}% the last time. Plug the frame in.`,
  });
  if (sent > 0) await kvPut(env, 'alert_state', { ...state, offlineSent: true });
}

// Estimates the time to a full battery from how fast the percentage has risen
// since this charge began. `since` is carried from one check-in to the next.
// A lithium cell slows down near the top, so this runs a little optimistic.
function chargeProgress(previous, now, charging, pct) {
  if (charging !== 'charging' || pct === null || pct < 0 || pct >= 100) return { since: null, minutesLeft: null };
  const since = previous?.chargeSince;
  const continues = since && previous.charging === 'charging' && pct >= since.pct
    && now - previous.seenAt < 30 * 60 * 1000;
  if (!continues) return { since: { at: now, pct }, minutesLeft: null };
  const gained = pct - since.pct;
  const minutes = (now - since.at) / 60000;
  // Too little movement gives a wild answer.
  if (gained < 2 || minutes < 2) return { since, minutesLeft: null };
  return { since, minutesLeft: Math.round(((100 - pct) * minutes) / gained) };
}

async function kvGet(env, key) {
  const row = await env.DB.prepare('SELECT v FROM kv WHERE k = ?').bind(key).first();
  return row ? JSON.parse(row.v) : undefined;
}

async function kvPut(env, key, value) {
  await env.DB.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
    .bind(key, JSON.stringify(value)).run();
}

async function kvDelete(env, key) {
  await env.DB.prepare('DELETE FROM kv WHERE k = ?').bind(key).run();
}

// D1 returns BLOB columns as plain arrays of numbers.
function blobBytes(value) {
  return value instanceof ArrayBuffer ? new Uint8Array(value) : Uint8Array.from(value);
}

function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function intInRange(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(400, `${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

function numberOrNull(value) {
  const n = Number(value);
  return value !== null && value !== '' && Number.isFinite(n) ? n : null;
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}
