// Accounts and sessions.
//
// Sign-in: Google OpenID Connect, authorization-code flow with PKCE (S256), `state` (CSRF) and
// `nonce` (replay). The ID token is taken straight from Google's token endpoint over TLS, which
// OpenID Connect Core §3.1.3.7 allows in place of a signature check; we still check iss, aud,
// exp, nonce and email_verified.
//
// Sessions: a random 256-bit token in an HttpOnly, SameSite=Lax cookie (Secure on https). Only its
// SHA-256 is stored, so a database leak does not leak usable sessions. 30-day expiry, sliding.
//
// Dev login (PRAVAH_DEV_LOGIN=1, never when NODE_ENV=production): sign in as any email without
// Google, for local use and tests.
import crypto from 'node:crypto';

export const SESSION_COOKIE = 'pravah_session';
const SESSION_DAYS = 30;
const STATE_TTL_MIN = 10;
export const SIGNUP_GRANT_CREDITS = Number(process.env.PRAVAH_SIGNUP_CREDITS ?? 50);

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const newId = (prefix) => `${prefix}_${crypto.randomBytes(9).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x')}`;

export function googleConfig(env = process.env) {
  return {
    clientId: env.GOOGLE_CLIENT_ID || '',
    clientSecret: env.GOOGLE_CLIENT_SECRET || '',
    authUrl: env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
    issuers: ['https://accounts.google.com', 'accounts.google.com'],
  };
}

export const devLoginEnabled = (env = process.env) => env.PRAVAH_DEV_LOGIN === '1' && env.NODE_ENV !== 'production';

/** Only same-site relative paths may be used as a post-login destination (no open redirect). */
export function safeReturnTo(v) {
  const s = String(v || '');
  return /^\/(?![/\\])[\w\-./?=&%#]*$/.test(s) ? s : '/app';
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionCookie(token, { secure, maxAgeDays = SESSION_DAYS } = {}) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.round(maxAgeDays * 86400)}${secure ? '; Secure' : ''}`;
}
export const clearCookie = ({ secure } = {}) => `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;

export class Auth {
  constructor({ db, audit, google = googleConfig(), publicUrl = '', fetchImpl = fetch }) {
    this.db = db;
    this.audit = audit;
    this.google = google;
    this.publicUrl = publicUrl.replace(/\/$/, '');
    this.fetch = fetchImpl;
  }

  get googleEnabled() { return !!(this.google.clientId && this.google.clientSecret); }
  redirectUri(origin) { return `${this.publicUrl || origin}/auth/google/callback`; }

  /** Step 1: remember state + PKCE verifier + nonce, return Google's consent URL. */
  async googleStart({ origin, returnTo }) {
    if (!this.googleEnabled) throw Object.assign(new Error('Google sign-in is not configured (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)'), { status: 503 });
    const state = b64url(crypto.randomBytes(24));
    const verifier = b64url(crypto.randomBytes(32));
    const nonce = b64url(crypto.randomBytes(16));
    await this.db.query('delete from oauth_states where created_at < now() - make_interval(mins => $1)', [STATE_TTL_MIN]);
    await this.db.query('insert into oauth_states(state, code_verifier, nonce, return_to) values ($1,$2,$3,$4)', [state, verifier, nonce, safeReturnTo(returnTo)]);
    const u = new URL(this.google.authUrl);
    u.search = new URLSearchParams({
      client_id: this.google.clientId, redirect_uri: this.redirectUri(origin), response_type: 'code',
      scope: 'openid email profile', state, nonce, code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256', prompt: 'select_account',
    }).toString();
    return u.toString();
  }

  /** Step 2: exchange the code, check the ID token, find or create the user. */
  async googleCallback({ origin, code, state }) {
    if (!code || !state) throw Object.assign(new Error('Sign-in was cancelled or the link is incomplete.'), { status: 400 });
    const row = await this.db.one(`delete from oauth_states where state=$1 and created_at > now() - make_interval(mins => $2)
      returning code_verifier, nonce, return_to`, [String(state), STATE_TTL_MIN]);
    if (!row) throw Object.assign(new Error('This sign-in link expired or was already used. Please try again.'), { status: 400 });
    const res = await this.fetch(this.google.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(code), client_id: this.google.clientId, client_secret: this.google.clientSecret,
        redirect_uri: this.redirectUri(origin), grant_type: 'authorization_code', code_verifier: row.code_verifier,
      }),
    });
    const tok = await res.json().catch(() => ({}));
    if (!res.ok || !tok.id_token) throw Object.assign(new Error(`Google sign-in failed (${tok.error || res.status})`), { status: 401 });
    const claims = decodeJwtPayload(tok.id_token);
    const now = Date.now() / 1000;
    const problems = [];
    if (!this.google.issuers.includes(claims.iss)) problems.push('issuer');
    if (claims.aud !== this.google.clientId && !(Array.isArray(claims.aud) && claims.aud.includes(this.google.clientId))) problems.push('audience');
    if (!(claims.exp > now)) problems.push('expired');
    if (claims.nonce !== row.nonce) problems.push('nonce');
    if (claims.email_verified !== true && claims.email_verified !== 'true') problems.push('email not verified');
    if (!claims.sub || !claims.email) problems.push('claims');
    if (problems.length) throw Object.assign(new Error(`Google sign-in rejected (${problems.join(', ')})`), { status: 401 });
    const user = await this.upsertUser({ email: claims.email, name: claims.name || '', picture: claims.picture || '', googleSub: claims.sub });
    return { user, returnTo: row.return_to };
  }

  /** Find by Google subject, else by email (linking), else create with the sign-up grant. */
  async upsertUser({ email, name = '', picture = '', googleSub = null }) {
    email = String(email).trim().toLowerCase();
    return this.db.tx(async (q) => {
      let [u] = googleSub ? await q('select * from users where google_sub=$1', [googleSub]) : [];
      if (!u) [u] = await q('select * from users where email=$1', [email]);
      if (u) {
        [u] = await q(`update users set name = coalesce(nullif($2,''), name), picture = coalesce(nullif($3,''), picture),
          google_sub = coalesce(google_sub, $4), last_login_at = now() where id=$1 returning *`, [u.id, name, picture, googleSub]);
        return { ...u, created: false };
      }
      const id = newId('usr');
      const admins = String(process.env.PRAVAH_ADMIN_EMAILS || '').toLowerCase().split(/[\s,]+/).filter(Boolean);
      const grant = Math.round(SIGNUP_GRANT_CREDITS * 1000);
      [u] = await q(`insert into users(id, email, name, picture, google_sub, role, balance_mc, last_login_at)
        values ($1,$2,$3,$4,$5,$6,$7, now()) returning *`, [id, email, name, picture, googleSub, admins.includes(email) ? 'admin' : 'user', grant]);
      if (grant) await q(`insert into credit_ledger(user_id, delta_mc, balance_mc, kind, ref, meta) values ($1,$2,$2,'grant','signup','{}')`, [id, grant]);
      return { ...u, created: true };
    });
  }

  async createSession(user, { ip = '', userAgent = '' } = {}) {
    if (user.disabled) throw Object.assign(new Error('This account is disabled.'), { status: 403 });
    const token = b64url(crypto.randomBytes(32));
    await this.db.query(`insert into sessions(id_hash, user_id, expires_at, ip, user_agent)
      values ($1,$2, now() + make_interval(days => $3), $4, $5)`, [sha256(token), user.id, SESSION_DAYS, ip, String(userAgent).slice(0, 300)]);
    return token;
  }

  /** The signed-in user for a request, or null. Extends the session at most once an hour. */
  async userFromRequest(req) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!token || token.length > 100) return null;
    const row = await this.db.one(`select u.*, s.id_hash, s.last_seen_at from sessions s join users u on u.id = s.user_id
      where s.id_hash=$1 and s.expires_at > now()`, [sha256(token)]);
    if (!row || row.disabled) return null;
    if (Date.now() - new Date(row.last_seen_at).getTime() > 3600_000) {
      await this.db.query(`update sessions set last_seen_at = now(), expires_at = now() + make_interval(days => $2) where id_hash=$1`, [row.id_hash, SESSION_DAYS]);
    }
    const { id_hash, last_seen_at, ...user } = row;
    return user;
  }

  async destroySession(req) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token) await this.db.query('delete from sessions where id_hash=$1', [sha256(token)]);
  }

  async destroyAllSessions(userId) { await this.db.query('delete from sessions where user_id=$1', [userId]); }
}

export function decodeJwtPayload(jwt) {
  const part = String(jwt).split('.')[1];
  if (!part) throw Object.assign(new Error('Malformed ID token'), { status: 401 });
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); }
  catch { throw Object.assign(new Error('Malformed ID token'), { status: 401 }); }
}

/** What the browser may see about a user. */
export const publicUser = (u) => u && ({
  id: u.id, email: u.email, name: u.name, picture: u.picture, role: u.role,
  credits: Math.floor(Number(u.balance_mc) / 10) / 100, createdAt: u.created_at,
});
