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
    env: { ...process.env, PORT: String(p), PRAVAH_DATA: dataDir, PRAVAH_WORKSPACE: path.join(dataDir, '..', 'ws'), ANTHROPIC_API_KEY: '', ...env },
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
