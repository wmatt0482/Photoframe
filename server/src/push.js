// Apple push notifications, sent straight from the Worker. Needs four values:
//   APNS_KEY      the .p8 key file's text (secret)
//   APNS_KEY_ID   the key's ten-character id (secret)
//   APNS_TEAM_ID  the Apple developer team
//   APNS_TOPIC    the app's bundle id
// Without them nothing is sent and nothing fails.

const encode = (s) => new TextEncoder().encode(s);
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function pushConfigured(env) {
  return Boolean(env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID && env.APNS_TOPIC);
}

// The signed token Apple asks for in place of a certificate.
async function providerToken(env, now) {
  const der = Uint8Array.from(atob(env.APNS_KEY.replace(/-----[^-]+-----|\s/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64url(encode(JSON.stringify({ alg: 'ES256', kid: env.APNS_KEY_ID })));
  const claims = b64url(encode(JSON.stringify({ iss: env.APNS_TEAM_ID, iat: Math.floor(now / 1000) })));
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encode(`${head}.${claims}`));
  return `${head}.${claims}.${b64url(signature)}`;
}

// Apple refuses senders that sign a new token more than once every 20 minutes
// (429 TooManyProviderTokenUpdates), and a token is good for an hour. So keep
// one in the database and reuse it for 45 minutes.
const TOKEN_REUSE_MS = 45 * 60 * 1000;
async function cachedProviderToken(env, now) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'apns_jwt'").first();
  const saved = row ? JSON.parse(row.v) : null;
  if (saved && saved.kid === env.APNS_KEY_ID && now >= saved.at && now - saved.at < TOKEN_REUSE_MS) return saved.jwt;
  const jwt = await providerToken(env, now);
  await env.DB.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
    .bind('apns_jwt', JSON.stringify({ jwt, at: now, kid: env.APNS_KEY_ID })).run();
  return jwt;
}

// Sends one alert to every registered phone. Returns how many Apple accepted.
export async function sendPush(env, now, { title, body }) {
  if (!pushConfigured(env)) return { configured: false, sent: 0 };
  const { results } = await env.DB.prepare('SELECT token, sandbox FROM push_devices').all();
  if (results.length === 0) return { configured: true, sent: 0 };

  const jwt = await cachedProviderToken(env, now);
  let sent = 0;
  let refused = null;   // Apple's reason for the last send it turned down
  for (const device of results) {
    const host = device.sandbox ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
    const res = await fetch(`https://${host}/3/device/${device.token}`, {
      method: 'POST',
      headers: {
        authorization: `bearer ${jwt}`,
        'apns-topic': env.APNS_TOPIC,
        'apns-push-type': 'alert',
        'apns-priority': '10',
      },
      body: JSON.stringify({ aps: { alert: { title, body }, sound: 'default' } }),
    });
    if (res.ok) {
      sent++;
      continue;
    }
    const reason = await res.text();
    console.error(`push failed ${res.status} ${reason.slice(0, 100)}`);
    refused = (reason.match(/"reason"\s*:\s*"(\w{1,60})"/) ?? [])[1] ?? `HTTP ${res.status}`;
    // The app was deleted or the token belongs to the other environment.
    if (res.status === 410 || /BadDeviceToken|Unregistered/.test(reason)) {
      await env.DB.prepare('DELETE FROM push_devices WHERE token = ?').bind(device.token).run();
    }
  }
  return refused ? { configured: true, sent, refused } : { configured: true, sent };
}
