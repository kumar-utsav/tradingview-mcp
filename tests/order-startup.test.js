import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ensureOrderConnection, startOrderServiceInBackground } from '../src/core/order-startup.js';

const refused = () => { throw Object.assign(Error('connect ECONNREFUSED 127.0.0.1:9222'), { code: 'ECONNREFUSED' }); };
test('an existing debugging connection does not relaunch or close TradingView', async () => {
  assert.deepEqual(await ensureOrderConnection({ probe: async () => [], running: () => { throw Error('Must not inspect processes'); }, launch: () => { throw Error('Must not launch'); } }), { launched: false });
});
test('normal TradingView launch produces an actionable error without killing the current session', async () => {
  let launches = 0;
  await assert.rejects(ensureOrderConnection({ probe: refused, platform: 'darwin', running: () => true, launch: () => { launches++; } }), /Quit TradingView with Cmd\+Q/);
  assert.equal(launches, 0);
});
test('closed TradingView is launched with kill_existing false and rechecked', async () => {
  let probes = 0, options;
  const r = await ensureOrderConnection({ platform: 'darwin', running: () => false, probe: async () => { if (++probes === 1) refused(); return []; }, launch: async o => { options = o; return { pid: 123 }; } });
  assert.equal(options.kill_existing, false); assert.equal(options.port, 9222);
  assert.deepEqual(r, { launched: true, pid: 123 }); assert.equal(probes, 2);
});
test('an app that opens without its debugging connection never reports ready', async () => {
  await assert.rejects(ensureOrderConnection({ platform: 'darwin', running: () => false, probe: refused, launch: async () => ({}) }), /not ready/);
});
test('unexpected connection errors are preserved without launching another app', async () => {
  await assert.rejects(ensureOrderConnection({ probe: async () => { throw Error('Invalid debugging response'); }, launch: () => { throw Error('Must not launch'); } }), /Invalid debugging response/);
});
function backgroundFixture(message) {
  const child = new EventEmitter(), seen = { closed: false, disconnected: false, detached: false, killed: false };
  child.disconnect = () => { seen.disconnected = true; };
  child.unref = () => { seen.detached = true; };
  child.kill = () => { seen.killed = true; };
  return { seen, deps: { logPath: '/tmp/mock-order-buttons.log', mkdir: async () => {}, open: async () => ({ fd: 42, close: async () => { seen.closed = true; } }), fork: (file, args, opts) => { Object.assign(seen, { file, args, opts }); setImmediate(() => child.emit('message', message)); return child; } } };
}
test('background startup detaches only after explicit readiness and preserves launcher options', async () => {
  const f = backgroundFixture({ type: 'order-buttons-ready', pid: 12, broker: 'Replay Trading' });
  const r = await startOrderServiceInBackground('/script.mjs', ['--replay', '--sizes', '4,3,2,1'], f.deps);
  assert.deepEqual(f.seen.args, ['serve', '--replay', '--sizes', '4,3,2,1']);
  assert.equal(f.seen.opts.detached, true); assert.equal(f.seen.opts.stdio[3], 'ipc');
  assert.equal(f.seen.closed, true); assert.equal(f.seen.disconnected, true); assert.equal(f.seen.detached, true); assert.equal(f.seen.killed, false); assert.equal(r.background, true);
});
test('background startup reports the child error instead of claiming success', async () => {
  const f = backgroundFixture({ type: 'order-buttons-error', error: 'Connect the intended broker first' });
  await assert.rejects(startOrderServiceInBackground('/script.mjs', ['--connected'], f.deps), /Connect the intended broker/);
  assert.equal(f.seen.killed, true); assert.equal(f.seen.detached, false);
});
