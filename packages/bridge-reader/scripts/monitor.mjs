// node scripts/monitor.mjs — finite, synthetic, count-only JSON Lines demo.
import { once } from 'node:events';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { readCheckpoint, reconcileFile } from '../src/monitor.mjs';

async function scan(file, restart) {
  if (restart && (await readCheckpoint(file))?.highUid !== 3) {
    throw new Error('Expected the original complete baseline after restart');
  }
  const burst = Array.from({ length: 32 }, (_, i) => ({ uid: i + 4, read: i % 2 === 0 }));
  const inventory = [1, 2, 3, ...burst.map(row => row.uid)];
  async function tick(phase, uids, complete = true, generation = '1') {
    await wait(40);
    const { notice } = await reconcileFile(file, () => {
      if (!uids) throw new Error('Simulated connection loss');
      return { scope: 'synthetic-inbox', generation, uids, complete, at: new Date().toISOString() };
    });
    parentPort.postMessage({ phase, status: notice.status, newCount: notice.newCount,
      ...(phase === 'catch-up' && {
        fixtureRead: burst.filter(row => row.read).length,
        fixtureUnread: burst.filter(row => !row.read).length,
      }),
    });
  }
  if (!restart) {
    await tick('baseline', [1, 2, 3]);
    await tick('gap', null);
    await tick('partial-burst', inventory.slice(-25), false);
    return;
  }
  await tick('catch-up', inventory);
  await tick('replay', [...inventory, 35, 35]);
  await tick('reset', [1, 2], true, '2');
  await tick('post-reset', [1, 2, 3], true, '2');
}

if (!isMainThread) {
  await scan(workerData.file, workerData.restart);
} else {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-monitor-demo-'));
  const file = join(dir, 'checkpoint.json');
  try {
    // Stop the first worker completely. Its successor receives no in-memory state.
    for (const restart of [false, true]) {
      const worker = new Worker(new URL(import.meta.url), { workerData: { file, restart } });
      worker.on('message', event => process.stdout.write(JSON.stringify(event) + '\n'));
      const [code] = await once(worker, 'exit');
      if (code !== 0) throw new Error('Synthetic monitor worker failed');
    }
  } finally {
    await rm(file, { force: true });
    await rmdir(dir); // refuse to delete unexpected files
  }
}
