import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { saveDayMarkings } from '../src/core/day-markings.js';
import { assertCapturePath } from './capture-paths.mjs';
import { cleanupCompletedPack } from './capture-cleanup.mjs';

const snapshotFile = 'drawings-only.json';

export async function publishDrawingSnapshot(directory, save = saveDayMarkings) {
  directory = assertCapturePath(directory);
  const { source, date, snapshot, capturedAt } = JSON.parse(
    await fs.readFile(path.join(directory, snapshotFile), 'utf8'),
  );
  const markingCount = await save(source, date, snapshot, capturedAt);
  const result = {
    status: 'complete', date, capture_kind: 'drawings_only', trade_count: 0,
    symbol: snapshot.symbol, marking_count: markingCount, chart_released: true,
  };
  await fs.writeFile(path.join(directory, 'notes-only-complete.json'), JSON.stringify(result, null, 2));
  await cleanupCompletedPack(directory);
  return result;
}

export async function finishDrawingSnapshot(directory, capture, save) {
  await fs.writeFile(path.join(directory, snapshotFile), JSON.stringify(capture, null, 2), { flag: 'wx', flush: true });
  return publishDrawingSnapshot(directory, save);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (!process.argv[2]) throw Error('Usage: drawings-only.mjs PACK');
    console.log(JSON.stringify(await publishDrawingSnapshot(process.argv[2]), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
