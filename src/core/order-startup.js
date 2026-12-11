import CDP from 'chrome-remote-interface';
import { execFileSync, fork } from 'node:child_process';
import { mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { CDP_HOST, CDP_PORT } from '../connection.js';
import { launch } from './health.js';

function tradingViewRunning() {
  try { execFileSync('/usr/bin/pgrep', ['-x', 'TradingView'], { stdio: 'ignore' }); return true; }
  catch (error) { if (error.status === 1) return false; throw error; }
}

export async function ensureOrderConnection(deps = {}) {
  const probe = deps.probe || (() => CDP.List({ host: CDP_HOST, port: CDP_PORT }));
  try { await probe(); return { launched: false }; }
  catch (error) { if (!['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(error.code)) throw error; }
  if ((deps.platform || process.platform) !== 'darwin') throw Error(`TradingView's local connection is unavailable on port ${CDP_PORT}. Launch TradingView with --remote-debugging-port=${CDP_PORT}, then start the shortcuts again.`);
  if ((deps.running || tradingViewRunning)()) throw Error(`TradingView is running without its local shortcut connection (port ${CDP_PORT}). Quit TradingView with Cmd+Q when it is safe to leave the current session, then run this launcher again. The launcher will reopen TradingView correctly; it will not close your session automatically.`);
  const result = await (deps.launch || launch)({ port: CDP_PORT, kill_existing: false });
  try { await probe(); }
  catch { throw Error(`TradingView opened but its local connection is not ready on port ${CDP_PORT}. Wait for TradingView to finish loading, then run the shortcut launcher again.`); }
  return { launched: true, pid: result.pid };
}

/** Detach from Terminal only after the child confirms its chart link is ready. */
export async function startOrderServiceInBackground(modulePath, args, deps = {}) {
  const logPath = deps.logPath || join(homedir(), '.local/state/tradingview-mcp/order-buttons.log');
  await (deps.mkdir || mkdir)(dirname(logPath), { recursive: true });
  const log = await (deps.open || open)(logPath, 'a', 0o600);
  let child;
  try { child = (deps.fork || fork)(modulePath, ['serve', ...args], { detached: true, stdio: ['ignore', log.fd, log.fd, 'ipc'] }); }
  finally { await log.close(); }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(Error(`Shortcut startup timed out. Bring the intended connected TradingView chart to the front and try again. Log: ${logPath}`)), deps.timeoutMs || 40000);
    const cleanup = () => { clearTimeout(timer); child.removeListener('message', message); child.removeListener('error', fail); child.removeListener('exit', exit); };
    const fail = error => { cleanup(); child.kill('SIGTERM'); reject(error); };
    const exit = code => fail(Error(`Shortcut service exited before it was ready (${code}). Log: ${logPath}`));
    const message = data => {
      if (data?.type === 'order-buttons-error') return fail(Error(data.error));
      if (data?.type !== 'order-buttons-ready') return;
      cleanup(); child.disconnect(); child.unref();
      resolve({ ...data, background: true, log: logPath });
    };
    child.on('message', message); child.once('error', fail); child.once('exit', exit);
  });
}
