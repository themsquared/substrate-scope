// Offline checks for lib/auth.mjs against a mock OIDC IdP on 127.0.0.1.
//   node tools/auth-selftest.mjs
// Covers: discovery, device authorization (authorization_pending, slow_down),
// the refresh-token cache, refresh rotation, a dead refresh token sending the
// caller back to sign-in, an IdP that refuses offline tokens, client
// credentials with client_secret_basic, and token-file rotation.
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { authFromEnv, describeToken } from '../lib/auth.mjs';

const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = claims => `${b64({ alg: 'none' })}.${b64(claims)}.sig`;
const quiet = { log() {}, warn() {} };

// ── mock IdP ────────────────────────────────────────────────────────────────
const idp = { life: 300, deny: false, fail5xx: 0, pending: 0, slowDown: false, refuseOffline: false, killRefresh: false, n: 0, seen: [] };
const server = createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c).on('end', () => {
    const p = Object.fromEntries(new URLSearchParams(body));
    const send = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const issuer = `http://127.0.0.1:${server.address().port}/realms/t`;
    idp.seen.push({ path: req.url, p, auth: req.headers.authorization ?? '' });
    if (req.url === '/realms/t/.well-known/openid-configuration')
      return send(200, { issuer, token_endpoint: `${issuer}/token`, device_authorization_endpoint: `${issuer}/device`,
                         token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'] });
    if (req.url === '/realms/t/device')
      return send(200, { device_code: 'dc1', user_code: 'ABCD-EFGH', verification_uri: `${issuer}/device-page`,
                         verification_uri_complete: `${issuer}/device-page?user_code=ABCD-EFGH`, expires_in: 30, interval: 1 });
    if (req.url !== '/realms/t/token') return send(404, { error: 'not_found' });
    const tok = sub => ({ access_token: jwt({ iss: issuer, sub, aud: ['kagent-enterprise-api'], Groups: ['scope-readers'],
                                             exp: Math.floor(Date.now() / 1000) + idp.life, n: ++idp.n }),
                          expires_in: idp.life, refresh_token: `rt${idp.n}` });
    if (p.grant_type === 'urn:ietf:params:oauth:grant-type:device_code') {
      if (idp.fail5xx > 0) { idp.fail5xx--; res.writeHead(503); return res.end('upstream unavailable'); }
      if (idp.deny) return send(400, { error: 'access_denied', error_description: 'denied by user' });
      if (idp.slowDown) { idp.slowDown = false; return send(400, { error: 'slow_down' }); }
      if (idp.pending-- > 0) return send(400, { error: 'authorization_pending' });
      if (idp.refuseOffline) return send(400, { error: 'not_allowed', error_description: 'Offline tokens not allowed for the user or client' });
      return send(200, tok('user-1'));
    }
    if (p.grant_type === 'refresh_token') {
      if (idp.killRefresh) return send(400, { error: 'invalid_grant', error_description: 'Session not active' });
      return send(200, tok('user-1'));
    }
    if (p.grant_type === 'client_credentials') {
      if (req.headers.authorization !== 'Basic ' + Buffer.from('svc:s3cret').toString('base64')) return send(401, { error: 'invalid_client' });
      const t = tok('svc-1'); delete t.refresh_token; return send(200, t);
    }
    send(400, { error: 'unsupported_grant_type' });
  });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const ISSUER = `http://127.0.0.1:${server.address().port}/realms/t`;
const dir = mkdtempSync(join(tmpdir(), 'scope-auth-'));
const wait = async (f, ms = 8000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise(r => setTimeout(r, 50)); } };

try {
  // describeToken
  assert.equal(describeToken('opaque').opaque, true);
  const d = describeToken(jwt({ sub: 's', aud: 'other', preferred_username: 'u' }));
  assert.equal(d.user, 'u'); assert.deepEqual(d.aud, ['other']); assert.equal(d.warnings.length, 2);

  // none
  assert.equal(authFromEnv({}).kind, 'none');
  assert.throws(() => authFromEnv({ KAGENT_OIDC_ISSUER: ISSUER }), /KAGENT_OIDC_CLIENT_ID/);

  // device: pending + slow_down, then token; refresh token cached 0600
  const cache = join(dir, 'cache.json');
  const env = { KAGENT_OIDC_ISSUER: ISSUER, KAGENT_OIDC_CLIENT_ID: 'cli', KAGENT_OIDC_TOKEN_CACHE: cache };
  idp.pending = 1; idp.slowDown = true;
  let a = authFromEnv(env, { log: quiet });
  assert.equal(a.kind, 'device');
  assert.equal(await a.token(), '');                        // starts sign-in, no token yet
  assert.equal(a.status().state, 'sign-in');                // at once, before the IdP has answered
  await wait(() => a.status().device?.user_code);
  assert.equal(a.status().device.user_code, 'ABCD-EFGH');
  const dev = idp.seen.find(s => s.path.endsWith('/device'));
  assert.equal(dev.p.scope, 'openid offline_access'); assert.equal(dev.p.client_id, 'cli');
  await wait(() => a.status().state === 'ok', 15000);       // 1 slow_down (+5 s) and 1 pending
  const t1 = await a.token();
  assert.equal(describeToken(t1).sub, 'user-1');
  assert.equal(statSync(cache).mode & 0o777, 0o600);
  const rt1 = JSON.parse(readFileSync(cache, 'utf8')).refresh_token;

  // a new process renews from the cache, no sign-in; rotation saves the new refresh token
  a = authFromEnv(env, { log: quiet });
  const t2 = await a.token();
  assert.ok(t2 && t2 !== t1);
  assert.equal(a.status().device, null);
  assert.notEqual(JSON.parse(readFileSync(cache, 'utf8')).refresh_token, rt1);

  // invalidate() (the controller refused the token) drops it; a dead refresh
  // token clears the cache and starts a new sign-in at once
  idp.killRefresh = true; a.invalidate();
  assert.equal(await a.token(), '');
  assert.throws(() => readFileSync(cache));
  await wait(() => a.status().device?.user_code === 'ABCD-EFGH');
  idp.killRefresh = false;
  await wait(() => a.status().state === 'ok', 15000);       // signed in again
  assert.ok(JSON.parse(readFileSync(cache, 'utf8')).refresh_token);

  // renewal before expiry: a 5 s token is renewed after 4 s (a fifth of its life early)
  idp.life = 5;
  const r = authFromEnv({ ...env, KAGENT_OIDC_TOKEN_CACHE: cache }, { log: quiet });
  const r1 = await r.token();
  await new Promise(res => setTimeout(res, 3500));
  assert.equal(await r.token(), r1);
  await new Promise(res => setTimeout(res, 700));
  const r2 = await r.token();
  assert.ok(r2 && r2 !== r1);
  idp.life = 300;

  // a second forced renewal within 30 s is ignored (a 401 loop must not mint tokens)
  const before = idp.seen.length;
  r.invalidate(r2); await r.token();
  const r3 = await r.token();
  r.invalidate(r3); assert.equal(await r.token(), r3);
  assert.equal(idp.seen.filter((x, i) => i >= before && x.p.grant_type === 'refresh_token').length, 1);
  r.invalidate('some-older-token');                         // a token that is no longer current: ignored
  assert.equal(await r.token(), r3);

  // a 503 while polling does not end the sign-in; a denied sign-in is not retried on every call
  const g = authFromEnv({ ...env, KAGENT_OIDC_TOKEN_CACHE: 'off' }, { log: quiet });
  idp.fail5xx = 1;
  assert.equal(await g.token(), '');
  await wait(() => g.status().state === 'ok', 10000);
  const h = authFromEnv({ ...env, KAGENT_OIDC_TOKEN_CACHE: 'off' }, { log: quiet });
  idp.deny = true;
  await h.token();
  await wait(() => h.status().state === 'error', 10000);
  assert.match(h.status().error, /access_denied/);
  const devices = idp.seen.filter(x => x.path.endsWith('/device')).length;
  for (let i = 0; i < 5; i++) assert.equal(await h.token(), '');
  assert.equal(idp.seen.filter(x => x.path.endsWith('/device')).length, devices);
  idp.deny = false;

  // the IdP refuses offline tokens: the error says what to change
  const env2 = { ...env, KAGENT_OIDC_TOKEN_CACHE: 'off' };
  idp.refuseOffline = true;
  const b = authFromEnv(env2, { log: quiet });
  await assert.rejects(b.login(), /allow offline access.*KAGENT_OIDC_SCOPES=openid/);
  idp.refuseOffline = false;

  // client credentials, client_secret_basic, secret from a file
  writeFileSync(join(dir, 'secret'), 's3cret\n');
  const c = authFromEnv({ KAGENT_OIDC_ISSUER: ISSUER, KAGENT_OIDC_CLIENT_ID: 'svc', KAGENT_OIDC_CLIENT_SECRET_FILE: join(dir, 'secret') }, { log: quiet });
  assert.equal(c.kind, 'client-credentials');
  assert.equal(describeToken(await c.token()).sub, 'svc-1');
  const cc = idp.seen.filter(s => s.p.grant_type === 'client_credentials').at(-1);
  assert.equal(cc.p.client_secret, undefined); assert.equal(cc.p.scope, undefined);

  // token file: re-read when it changes
  const tf = join(dir, 'token');
  writeFileSync(tf, 'one\n');
  const f = authFromEnv({ KAGENT_TOKEN_FILE: tf }, { log: quiet });
  assert.equal(await f.token(), 'one');
  await new Promise(r => setTimeout(r, 20));
  writeFileSync(tf, 'two-longer\n');
  assert.equal(await f.token(), 'two-longer');

  // static token and the bundled development IdP keep X-User-Id
  assert.equal(await authFromEnv({ KAGENT_TOKEN: ' abc ' }).token(), 'abc');
  assert.equal(authFromEnv({ KAGENT_AUTOAUTH_URL: 'http://127.0.0.1:1/x' }).keepUserHeader, true);

  console.log('auth selftest ok');
} finally {
  server.close(); rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
