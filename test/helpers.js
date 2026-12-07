// Shared helpers for tests that spawn the real HTTP server.
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
});

/** Spawn a server process on a free port with its own data dir. */
export async function startServer(dataDir, env = {}) {
  const p = await freePort();
  const proc = spawn(process.execPath, ['server/server.js'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env, PORT: String(p), PRAVAH_DATA: dataDir, PRAVAH_WORKSPACE: path.join(dataDir, '..', 'ws'), ANTHROPIC_API_KEY: '',
      // tests: in-memory database, dev login on, quiet logs, enough credits, one admin
      PRAVAH_DB: 'memory', PRAVAH_DEV_LOGIN: '1', PRAVAH_LOG: 'off', PRAVAH_SIGNUP_CREDITS: '1000', PRAVAH_ADMIN_EMAILS: 'admin@example.com',
      NODE_ENV: 'test', DATABASE_URL: '', GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', VOYAGE_API_KEY: '',
      ...env,
    },
  });
  let out = '';
  await new Promise((resolve, reject) => {
    proc.once('exit', (c) => reject(new Error(`server exited early (${c})`)));
    proc.stdout.on('data', (d) => { out += d; if (out.includes('http://')) resolve(); });
  });
  return { proc, port: p, base: `http://127.0.0.1:${p}`, log: () => out };
}

export const stopServer = (proc) => new Promise((resolve) => {
  if (proc.exitCode !== null) return resolve();
  proc.removeAllListeners('exit');
  proc.once('exit', resolve);
  proc.kill();
});

export const apiAt = async (base, method, url, body, headers = {}) => {
  const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
};

/** Sign in with dev login; returns an api(method, url, body, headers) bound to that session. */
export async function signIn(base, email = 'admin@example.com', name) {
  const res = await fetch(`${base}/auth/dev-login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, name }) });
  if (!res.ok) throw new Error(`dev login failed: ${res.status} ${await res.text()}`);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const api = async (method, url, body, headers = {}) => {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', cookie, ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
  };
  return { api, cookie, email };
}
