import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { evaluateAsync, disconnect } from '../src/connection.js';
import { replaySnapshotExpression, pacific } from '../src/core/replay-capture.js';
import { freezeReplayDay } from './replay-backtest-freeze.mjs';
import { publishNotes } from './backtest-notes.mjs';
import { captureRoot } from './capture-paths.mjs';
import { isoDate } from './verify-tags.mjs';

function tickerSlug(symbol) {
  const base = String(symbol || 'trade').split(':').pop().replace(/1!$/, '').toLowerCase();
  const clean = base.replace(/[^a-z0-9]+/g, '');
  return clean || 'trade';
}

function runStamp(now = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
}

export function buildBlankNotesInput(date, ledger) {
  return {
    date,
    user_finished: true,
    raw_dictation: '',
    trades: ledger.trades.map((trade, index) => ({
      number: index + 1,
      source_id: trade.source_id,
      no_note: true,
    })),
  };
}

export async function hideHudForCapture(readAsync = evaluateAsync) {
  const previous = await readAsync(`(() => {
    const ids = ['tv-order-hud-root', 'tv-order-hud-menu', 'tv-order-hud-replay-pop'];
    const prev = {};
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el) {
        prev[id] = el.style.visibility;
        el.style.visibility = 'hidden';
      }
    }
    return prev;
  })()`).catch(() => null);
  return async () => {
    if (!previous || !Object.keys(previous).length) return;
    await readAsync(`(() => {
      const prev = ${JSON.stringify(previous)};
      for (const [id, vis] of Object.entries(prev)) {
        const el = document.getElementById(id);
        if (el) el.style.visibility = vis;
      }
      return true;
    })()`).catch(() => {});
  };
}

export async function captureAndSaveBacktest({ date = null, directory = null, deps = {} } = {}) {
  const readAsync = deps.evaluateAsync || evaluateAsync;
  const freeze = deps.freezeReplayDay || freezeReplayDay;
  const publish = deps.publishNotes || publishNotes;
  const hideHud = deps.hideHud || (() => hideHudForCapture(readAsync));
  const now = deps.now ? deps.now() : new Date();

  let resolvedDate = date ? isoDate(date) : null;
  let symbol = null;
  if (!resolvedDate || !directory) {
    const snap = await readAsync(replaySnapshotExpression);
    symbol = snap.symbol || null;
    if (!resolvedDate) {
      if (!Number.isFinite(snap.replay_time)) throw Error('Replay current date unavailable; pause replay before capturing');
      resolvedDate = isoDate(pacific(snap.replay_time * 1000).date);
    }
  }

  const packDir = directory || path.join(captureRoot, 'backtest', `${resolvedDate}-${runStamp(now)}-${tickerSlug(symbol)}`);

  const restoreHud = await hideHud();
  let frozen;
  try {
    frozen = await freeze(resolvedDate, packDir, {
      grouping: 'per_entry',
      notesOnly: true,
      automaticPositions: true,
      ...(deps.freezeDeps ? { deps: deps.freezeDeps } : {}),
    });
  } finally {
    await restoreHud();
  }

  if (frozen.capture_kind === 'drawings_only') {
    return frozen;
  }

  const ledger = JSON.parse(await fs.readFile(path.join(packDir, 'ledger.json'), 'utf8'));
  const notesInput = buildBlankNotesInput(resolvedDate, ledger);
  const notesInputPath = path.join(packDir, 'notes-input.json');
  await fs.writeFile(notesInputPath, JSON.stringify(notesInput, null, 2));

  const published = await publish(packDir, notesInputPath, deps.publishOptions);
  return {
    ...published,
    symbol: ledger.symbol || symbol,
    trade_count: ledger.trade_count,
    chart_released: frozen.chart_released === true,
    notes_deferred: true,
  };
}

export function parseCliArgs(args = []) {
  let date = null;
  let directory = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--date') {
      date = args[++i] || null;
    } else if (arg === '--pack') {
      directory = args[++i] || null;
    } else if (!arg.startsWith('--') && !date) {
      date = arg;
    } else {
      throw Error(`Unknown argument: ${arg}`);
    }
  }
  return { date, directory };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  (async () => {
    try {
      const opts = parseCliArgs(process.argv.slice(2));
      const result = await captureAndSaveBacktest(opts);
      console.log(JSON.stringify(result, null, 2));
    } finally {
      await disconnect().catch(() => {});
    }
  })().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
