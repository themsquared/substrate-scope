// Bearer tokens for the kagent controller API (gRPC-Web under /api and A2A
// under /agents). A kagent Enterprise controller with an OIDC issuer wants
// `Authorization: Bearer <access token>` whose `aud` holds one of its allowed
// audiences (chart default kagent-enterprise-api) and whose groups claim
// (chart default `Groups`) matches an EnterpriseKagentRBACPolicy. OSS kagent
// takes no token and reads X-User-Id instead.
//
// One source is active, picked from the environment in this order:
//   KAGENT_TOKEN_FILE          a file holding an access token, re-read whenever it changes
//   KAGENT_TOKEN               a static access token
//   KAGENT_OIDC_ISSUER + KAGENT_OIDC_CLIENT_ID
//       with KAGENT_OIDC_CLIENT_SECRET(_FILE): client credentials grant
//       without a secret:                      device authorization grant (sign in once
//                                              in a browser), then refresh-token renewal
//   KAGENT_AUTOAUTH_URL        the bundled development IdP of a kagent Enterprise install
//                              with no issuer (POST {user_type:"admin"})
//   none of these              no token (OSS kagent: X-User-Id only)
//
// Zero dependencies: fetch, fs and crypto from Node.
import { readFileSync, writeFileSync, renameSync, statSync, mkdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const SKEW_MS = 60_000;          // renew this long before the access token expires
const RETRY_MS = 10_000;         // after a failed token call, wait this long before the next one
const HARD_RETRY_MS = 60_000;    // after a sign-in the IdP refused outright (denied, bad client)
const FORCE_GAP_MS = 30_000;     // at most one forced renewal (controller said 401) per this long

// Claims of a JWT, or null for an opaque token. Display and checks only: the
// controller verifies the signature, Scope never trusts these.
export function jwtClaims(tok) {
  const p = String(tok ?? '').split('.');
  if (p.length !== 3) return null;
  try { return JSON.parse(Buffer.from(p[1], 'base64url').toString('utf8')); } catch { return null; }
}

// Who a token says it is, and whether the controller is likely to accept it.
export function describeToken(tok, { expectAud = 'kagent-enterprise-api', groupsClaim = 'Groups' } = {}) {
  const c = jwtClaims(tok);
  if (!c) return { opaque: true };
  const aud = c.aud == null ? [] : [].concat(c.aud);
  const groups = c[groupsClaim] == null ? null : [].concat(c[groupsClaim]);
  const out = { opaque: false, sub: c.sub ?? '', user: c.preferred_username || c.email || c.sub || c.client_id || '',
                iss: c.iss ?? '', aud, groups, exp: typeof c.exp === 'number' ? c.exp * 1000 : null };
  const warn = [];
  if (expectAud && !aud.includes(expectAud)) warn.push(`aud is [${aud.join(', ')}], not ${expectAud}: the controller will refuse it unless enterprise.oidc.allowedAudiences lists one of these`);
  if (groups == null) warn.push(`no "${groupsClaim}" claim: only policies that match the user (sub) apply`);
  if (warn.length) out.warnings = warn;
  return out;
}

async function form(url, params, { basic, timeout = 10_000 } = {}) {
  const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (basic) headers.authorization = 'Basic ' + Buffer.from(`${encodeURIComponent(basic[0])}:${encodeURIComponent(basic[1])}`).toString('base64');
  const body = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '')).toString();
  let r, text;
  try {
    r = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeout) });
    text = await r.text();
  } catch (e) {
    const err = new Error(`${new URL(url).host} unreachable: ${e.cause?.code ?? e.cause?.message ?? e.message}`);
    err.network = true; throw err;
  }
  let j = null; try { j = JSON.parse(text); } catch {}
  if (!r.ok || !j || j.error) {
    const err = new Error(j?.error ? `${j.error}${j.error_description ? `: ${j.error_description}` : ''}` : `HTTP ${r.status} from ${url}: ${text.slice(0, 160)}`);
    err.oauth = j?.error ?? null; err.status = r.status; throw err;
  }
  return j;
}

const readSecret = (v, file) => {
  if (file) return readFileSync(file, 'utf8').trim();
  return v ? String(v).trim() : '';
};

export function authFromEnv(env = process.env, { log = console } = {}) {
  const expectAud = env.KAGENT_OIDC_EXPECT_AUD ?? 'kagent-enterprise-api';
  const groupsClaim = env.KAGENT_OIDC_GROUPS_CLAIM || 'Groups';
  const describe = tok => describeToken(tok, { expectAud, groupsClaim });
  const base = { invalidate() {}, async login() { return this.status(); } };

  // ── a token file (rotated by something else: a sidecar, a cron job, a CLI) ──
  if (env.KAGENT_TOKEN_FILE) {
    const path = env.KAGENT_TOKEN_FILE;
    let cache = { key: '', tok: '', error: '' };
    const read = () => {
      try {
        const st = statSync(path);
        const key = `${st.mtimeMs}:${st.size}`;
        if (key !== cache.key) cache = { key, tok: readFileSync(path, 'utf8').trim(), error: '' };
      } catch (e) { cache = { key: '', tok: '', error: `cannot read ${path}: ${e.code ?? e.message}` }; }
      return cache.tok;
    };
    return { ...base, kind: 'token-file', refreshable: true, bearer: true,
      async token() { return read(); },
      invalidate() { cache.key = ''; },      // re-read on the next call even if mtime did not move
      status() {
        const tok = read();
        return { kind: 'token-file', source: path, state: cache.error ? 'error' : tok ? 'ok' : 'error',
                 error: cache.error || (tok ? '' : `${path} is empty`), token: tok ? describe(tok) : null };
      } };
  }

  // ── a static token ─────────────────────────────────────────────────────────
  if (env.KAGENT_TOKEN) {
    const tok = String(env.KAGENT_TOKEN).trim();
    return { ...base, kind: 'token', refreshable: false, bearer: true,
      async token() { return tok; },
      status() {
        const d = describe(tok);
        const expired = d.exp && d.exp < Date.now();
        return { kind: 'token', source: 'KAGENT_TOKEN', state: expired ? 'error' : 'ok',
                 error: expired ? 'KAGENT_TOKEN has expired; use KAGENT_TOKEN_FILE or an OIDC source for long runs' : '', token: d };
      } };
  }

  // ── OIDC: client credentials, or device authorization + refresh ────────────
  if (env.KAGENT_OIDC_ISSUER || env.KAGENT_OIDC_CLIENT_ID) {
    const issuer = String(env.KAGENT_OIDC_ISSUER ?? '').replace(/\/+$/, '');
    const clientId = env.KAGENT_OIDC_CLIENT_ID ?? '';
    if (!issuer || !clientId) throw new Error('OIDC sign-in needs both KAGENT_OIDC_ISSUER and KAGENT_OIDC_CLIENT_ID');
    const secret = readSecret(env.KAGENT_OIDC_CLIENT_SECRET, env.KAGENT_OIDC_CLIENT_SECRET_FILE);
    const kind = secret ? 'client-credentials' : 'device';
    const scopeSet = env.KAGENT_OIDC_SCOPES != null;
    let scopes = scopeSet ? env.KAGENT_OIDC_SCOPES : kind === 'device' ? 'openid offline_access' : '';
    const audience = env.KAGENT_OIDC_AUDIENCE || '';         // only for IdPs that want an audience parameter
    const cacheFile = kind !== 'device' || env.KAGENT_OIDC_TOKEN_CACHE === 'off' ? null
      : env.KAGENT_OIDC_TOKEN_CACHE || join(homedir(), '.config', 'substrate-scope',
          `oidc-${createHash('sha256').update(`${issuer}\n${clientId}`).digest('hex').slice(0, 12)}.json`);

    let disco = null;
    async function discovery() {
      if (disco) return disco;
      const url = `${issuer}/.well-known/openid-configuration`;
      let r, j;
      try { r = await fetch(url, { signal: AbortSignal.timeout(10_000) }); j = await r.json(); }
      catch (e) { throw Object.assign(new Error(`OIDC discovery at ${url} failed: ${e.cause?.code ?? e.message}`), { network: true }); }
      if (!r.ok || !j?.token_endpoint) throw new Error(`OIDC discovery at ${url}: HTTP ${r.status}, no token_endpoint`);
      if (j.issuer && j.issuer.replace(/\/+$/, '') !== issuer)
        log.warn(`[scope] OIDC: discovery says issuer is ${j.issuer}, not ${issuer}; the controller compares tokens' iss with its own issuer setting`);
      const methods = j.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
      disco = { token: env.KAGENT_OIDC_TOKEN_URL || j.token_endpoint,
                device: env.KAGENT_OIDC_DEVICE_AUTHORIZATION_URL || j.device_authorization_endpoint || '',
                basic: methods.includes('client_secret_basic') || !methods.includes('client_secret_post') };
      return disco;
    }
    const clientAuth = d => !secret ? { params: { client_id: clientId } }
      : d.basic ? { basic: [clientId, secret], params: {} } : { params: { client_id: clientId, client_secret: secret } };

    // state
    let access = '', expiresAt = 0, renewAt = 0, refresh = '', lastError = '', retryAt = 0, inflight = null;
    let device = null;           // { user_code, verification_uri, verification_uri_complete, expires_at, promise }
    let signedInAt = 0, lastForced = 0;

    function readCache() {
      if (!cacheFile) return '';
      try {
        const c = JSON.parse(readFileSync(cacheFile, 'utf8'));
        return c.issuer === issuer && c.client_id === clientId && c.refresh_token ? c.refresh_token : '';
      } catch { return ''; }
    }
    function loadCache() { refresh = readCache() || refresh; }
    function saveCache() {
      if (!cacheFile) return;
      try {
        if (!refresh) { try { unlinkSync(cacheFile); } catch {} return; }
        mkdirSync(dirname(cacheFile), { recursive: true, mode: 0o700 });
        const tmp = `${cacheFile}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify({ issuer, client_id: clientId, refresh_token: refresh, saved_at: new Date().toISOString() }), { mode: 0o600 });
        renameSync(tmp, cacheFile);
      } catch (e) { log.warn(`[scope] OIDC: could not write the token cache ${cacheFile}: ${e.message}`); }
    }
    loadCache();

    function take(j) {
      access = j.access_token;
      const life = Number(j.expires_in) > 0 ? Number(j.expires_in) * 1000 : (describe(access).exp ?? Date.now() + 300_000) - Date.now();
      expiresAt = Date.now() + life;
      renewAt = expiresAt - Math.min(SKEW_MS, life / 5);   // a minute early, or a fifth of a short token's life
      if (j.refresh_token) refresh = j.refresh_token;   // rotation: keep the newest
      lastError = ''; retryAt = 0;
      if (kind === 'device') saveCache();
    }
    const fresh = () => access && Date.now() < renewAt ? access : '';

    async function clientCredentials() {
      const d = await discovery(), a = clientAuth(d);
      take(await form(d.token, { grant_type: 'client_credentials', scope: scopes, audience, ...a.params }, { basic: a.basic }));
    }
    async function useRefresh() {
      const d = await discovery(), a = clientAuth(d);
      const used = refresh;
      try { take(await form(d.token, { grant_type: 'refresh_token', refresh_token: used, ...a.params }, { basic: a.basic })); }
      catch (e) {
        // Only invalid_grant means the refresh token itself is dead (expired,
        // revoked, session ended). A bad client or a proxy error keeps it.
        if (e.oauth === 'invalid_grant') {
          // another Scope sharing the cache may have rotated it: take theirs
          const cached = readCache();
          if (cached && cached !== used) { refresh = cached; e.retrySoon = true; throw e; }
          refresh = '';
          if (cacheFile && readCache() === used) { try { unlinkSync(cacheFile); } catch {} }
        }
        throw e;
      }
    }

    // Device authorization (RFC 8628). Starts one sign-in at a time; the
    // prompt is logged and exposed in status() for the board.
    function startDevice() {
      if (device?.promise && Date.now() < device.expires_at) return device.promise;
      const p = (async () => {
        const d = await discovery();
        if (!d.device) throw new Error(`the issuer advertises no device_authorization_endpoint; set KAGENT_OIDC_DEVICE_AUTHORIZATION_URL, or use a client secret or KAGENT_TOKEN_FILE`);
        let j;
        try { j = await form(d.device, { client_id: clientId, scope: scopes, audience }); }
        catch (e) {
          if (e.oauth === 'invalid_scope' && !scopeSet && /offline_access/.test(scopes)) {
            log.warn('[scope] OIDC: the client may not request offline_access; signing in without it (a refresh then lasts only as long as the IdP session)');
            scopes = 'openid';
            j = await form(d.device, { client_id: clientId, scope: scopes, audience });
          } else throw e;
        }
        const exp = Date.now() + (Number(j.expires_in) || 600) * 1000;
        device = { ...device, user_code: j.user_code, verification_uri: j.verification_uri ?? j.verification_url,
                   verification_uri_complete: j.verification_uri_complete ?? '', expires_at: exp };
        log.log(`\x1b[1m[scope] sign in to kagent: open ${device.verification_uri_complete || device.verification_uri}`
          + `${device.verification_uri_complete ? '' : ` and enter code ${device.user_code}`} (code ${device.user_code}, expires in ${Math.round((exp - Date.now()) / 60000)}m)\x1b[0m`);
        let interval = Math.max(1, Number(j.interval) || 5) * 1000;
        while (Date.now() < exp) {
          await new Promise(r => setTimeout(r, interval));
          try {
            take(await form(d.token, { grant_type: DEVICE_GRANT, device_code: j.device_code, client_id: clientId }));
            signedInAt = Date.now();
            const who = describe(access);
            log.log(`[scope] signed in to kagent as ${who.user || '(opaque token)'}${who.groups ? ` groups [${who.groups.join(', ')}]` : ''}`
              + `${refresh ? '' : ' (no refresh token: sign in again when this token expires)'}`);
            for (const w of who.warnings ?? []) log.warn(`\x1b[33m[scope] token: ${w}\x1b[0m`);
            return;
          } catch (e) {
            if (e.oauth === 'authorization_pending') continue;
            if (e.oauth === 'slow_down') { interval += 5000; continue; }
            if (e.network || e.status >= 500 || e.oauth === 'temporarily_unavailable') { lastError = e.message; continue; }
            // the IdP took the sign-in but will not issue an offline refresh token for it
            if (/offline/i.test(e.message) && /offline_access/.test(scopes))
              throw new Error(`${e.message}. Ask the IdP admin to allow offline access for this user and client, `
                + `or set KAGENT_OIDC_SCOPES=openid (a refresh then lasts only as long as the IdP session)`);
            throw e;                                   // access_denied, expired_token, invalid_client, ...
          }
        }
        throw new Error('the sign-in code expired before anyone used it');
      })();
      device = { promise: p, expires_at: Date.now() + 15 * 60_000 };
      p.catch(e => {
        lastError = `sign-in failed: ${e.message}`;
        // a refused or misconfigured sign-in waits before the next code, so it is
        // not re-requested on every poll
        retryAt = Date.now() + (e.network || e.status >= 500 ? RETRY_MS : HARD_RETRY_MS);
        log.warn(`\x1b[33m[scope] OIDC ${lastError}\x1b[0m`);
      })
       .finally(() => { if (device?.promise === p) device = null; });
      return p;
    }

    async function renew() {
      if (kind === 'client-credentials') return clientCredentials();
      if (refresh) {
        try { return await useRefresh(); }
        catch (e) { if (refresh) throw e; }          // network trouble: keep the refresh token, retry later
      }
      startDevice();                                  // no refresh token: someone has to sign in
    }

    return { ...base, kind, refreshable: true, bearer: true,
      async token() {
        const t = fresh();
        if (t) return t;
        if (!inflight && Date.now() >= retryAt) {
          inflight = renew().catch(e => { lastError = e.message; retryAt = Date.now() + (e.retrySoon ? 0 : RETRY_MS); })
                            .finally(() => { inflight = null; });
        }
        if (inflight) await inflight;
        // a token that is near (not past) expiry still works while renewal retries
        return fresh() || (access && Date.now() < expiresAt ? access : '');
      },
      // The controller refused `used`. Renew, unless a newer token is already
      // here (a parallel call renewed first) or a forced renewal just ran.
      invalidate(used) {
        if (used && used !== access) return;
        if (Date.now() - lastForced < FORCE_GAP_MS) return;
        lastForced = Date.now();
        expiresAt = 0; renewAt = 0;
      },
      // Sign in now (device: wait for the browser step). For --login.
      async login() {
        if (kind === 'device') {
          if (refresh) {
            try { await useRefresh(); return this.status(); }
            catch (e) { lastError = e.message; if (refresh) throw e; }   // IdP unreachable: no new sign-in needed
          }
          await startDevice();
        } else await clientCredentials();
        return this.status();
      },
      status() {
        const live = access && Date.now() < expiresAt;
        const state = live ? 'ok' : device?.promise ? 'sign-in' : lastError ? 'error' : 'starting';
        return { kind, source: `${issuer} client ${clientId}`, state, error: lastError,
                 token: live ? describe(access) : null, expiresAt: live ? expiresAt : null,
                 refresh: kind === 'device' ? !!refresh : undefined, cacheFile: cacheFile ?? undefined,
                 signedInAt: signedInAt || undefined,
                 device: device?.user_code ? { user_code: device.user_code, verification_uri: device.verification_uri,
                   verification_uri_complete: device.verification_uri_complete, expires_at: device.expires_at } : null };
      } };
  }

  // ── the bundled development IdP (kagent Enterprise without an issuer) ──────
  if (env.KAGENT_AUTOAUTH_URL) {
    const url = env.KAGENT_AUTOAUTH_URL;
    let bearer = { tok: '', at: 0 }, error = '';
    return { ...base, kind: 'autoauth', refreshable: true, bearer: true, keepUserHeader: true,
      async token() {
        if (!bearer.tok || Date.now() - bearer.at > 240_000) {
          try {
            const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ user_type: 'admin' }), signal: AbortSignal.timeout(4000) });
            const j = await r.json(); if (j.access_token) { bearer = { tok: j.access_token, at: Date.now() }; error = ''; }
            else error = `no access_token from ${url}`;
          } catch (e) { error = `${url}: ${e.cause?.code ?? e.message}`; }
        }
        return bearer.tok;
      },
      invalidate() { bearer.at = 0; },
      status() { return { kind: 'autoauth', source: url, state: bearer.tok ? 'ok' : error ? 'error' : 'starting', error,
                          token: bearer.tok ? describe(bearer.tok) : null }; } };
  }

  return { ...base, kind: 'none', refreshable: false, bearer: false,
    async token() { return ''; },
    status() { return { kind: 'none', state: 'ok', error: '' }; } };
}
