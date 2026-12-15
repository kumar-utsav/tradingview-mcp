import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildBlankNotesInput,
  captureAndSaveBacktest,
  parseCliArgs,
} from './backtest-capture-save.mjs';

test('parseCliArgs supports positional date, --date, and --pack', () => {
  assert.deepEqual(parseCliArgs([]), { date: null, directory: null });
  assert.deepEqual(parseCliArgs(['2026-12-01']), { date: '2026-12-01', directory: null });
  assert.deepEqual(parseCliArgs(['--date', '2026-12-01', '--pack', '/tmp/p']), {
    date: '2026-12-01',
    directory: '/tmp/p',
  });
  assert.throws(() => parseCliArgs(['--unknown']), /Unknown argument/);
});

test('buildBlankNotesInput creates numbered no_note entries from ledger', () => {
  const input = buildBlankNotesInput('2026-12-01', {
    trades: [{ source_id: 'replay::a' }, { source_id: 'replay::b' }],
  });
  assert.deepEqual(input, {
    date: '2026-12-01',
    user_finished: true,
    raw_dictation: '',
    trades: [
      { number: 1, source_id: 'replay::a', no_note: true },
      { number: 2, source_id: 'replay::b', no_note: true },
    ],
  });
});

test('captureAndSaveBacktest auto-detects Pacific date, hides/restores HUD, and publishes blank notes', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'capture-save-test-'));
  const packDir = path.join(tmpDir, 'pack');
  const events = [];

  try {
    const result = await captureAndSaveBacktest({
      directory: packDir,
      deps: {
        evaluateAsync: async () => ({
          symbol: 'CME_MINI:MES1!',
          // 2026-12-01 07:30:00 PT (UTC-8) = 1796139000
          replay_time: 1796139000,
        }),
        hideHud: async () => {
          events.push('hideHud');
          return async () => { events.push('restoreHud'); };
        },
        freezeReplayDay: async (date, dir, opts) => {
          events.push(`freeze:${date}:${opts.grouping}:${opts.notesOnly}`);
          await fs.mkdir(dir, { recursive: true });
          await fs.writeFile(path.join(dir, 'ledger.json'), JSON.stringify({
            symbol: 'CME_MINI:MES1!',
            trade_count: 2,
            trades: [{ source_id: 'replay::1' }, { source_id: 'replay::2' }],
          }));
          return {
            date,
            capture_kind: 'replay_fills',
            chart_released: true,
            trade_count: 2,
          };
        },
        publishNotes: async (dir, inputPath) => {
          events.push('publish');
          const input = JSON.parse(await fs.readFile(inputPath, 'utf8'));
          assert.equal(input.date, '2026-12-01');
          assert.equal(input.user_finished, true);
          assert.deepEqual(input.trades, [
            { number: 1, source_id: 'replay::1', no_note: true },
            { number: 2, source_id: 'replay::2', no_note: true },
          ]);
          return {
            status: 'complete',
            date: '2026-12-01',
            net_pnl: -51.68,
            trades: [
              { number: 1, trade_id: 101, verified: true },
              { number: 2, trade_id: 102, verified: true },
            ],
          };
        },
      },
    });

    assert.deepEqual(events, [
      'hideHud',
      'freeze:2026-12-01:per_entry:true',
      'restoreHud',
      'publish',
    ]);
    assert.equal(result.status, 'complete');
    assert.equal(result.trade_count, 2);
    assert.equal(result.net_pnl, -51.68);
    assert.equal(result.notes_deferred, true);
    assert.equal(result.chart_released, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('captureAndSaveBacktest handles drawings_only without calling publishNotes and restores HUD on error', async () => {
  const events = [];
  const drawingsRes = await captureAndSaveBacktest({
    date: '2026-12-01',
    directory: '/tmp/unused-pack',
    deps: {
      hideHud: async () => {
        events.push('hide');
        return async () => { events.push('restore'); };
      },
      freezeReplayDay: async date => ({
        status: 'complete',
        date,
        capture_kind: 'drawings_only',
        trade_count: 0,
        chart_released: true,
      }),
      publishNotes: async () => {
        throw Error('should not publish drawings_only');
      },
    },
  });
  assert.equal(drawingsRes.capture_kind, 'drawings_only');
  assert.deepEqual(events, ['hide', 'restore']);

  const errEvents = [];
  await assert.rejects(
    captureAndSaveBacktest({
      date: '2026-12-01',
      directory: '/tmp/unused-pack-2',
      deps: {
        hideHud: async () => {
          errEvents.push('hide');
          return async () => { errEvents.push('restore'); };
        },
        freezeReplayDay: async () => {
          throw Error('redraw failed');
        },
      },
    }),
    /redraw failed/,
  );
  assert.deepEqual(errEvents, ['hide', 'restore']);
});
