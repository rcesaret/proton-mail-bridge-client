// node scripts/monitor.mjs — finite, synthetic, count-only JSON Lines demo.
import { once } from 'node:events';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { acknowledgeNotice, pollMonitor, readCheckpoint } from '../src/monitor.mjs';

const scope = 'synthetic-inbox';

async function scan(file, stage) {
  if (stage === 1 && (await readCheckpoint(file))?.highUid !== 3) {
    throw new Error('Expected the original complete baseline after restart');
  }
  const burst = Array.from({ length: 32 }, (_, i) => ({ uid: i + 4, read: i % 2 === 0 }));
  const inventory = [1, 2, 3, ...burst.map(row => row.uid)];
  async function tick(phase, uids, complete = true, generation = '1') {
    await wait(40);
    const { notice, pending, replayed } = await pollMonitor(file, () => {
      if (!uids) throw new Error('Simulated connection loss');
      return { scope, generation, generationAfter: generation, coverage: 'full',
        uids, complete, at: new Date().toISOString() };
    }, { scope });
    if (stage === 1) {
      // Simulate stopping between atomic commit and first delivery.
      if (!pending || replayed) throw new Error('Missing new durable count');
      return;
    }
    if (phase === 'catch-up' && !replayed) throw new Error('Missing recovered notice');
    const accepted = pending && once(parentPort, 'message');
    parentPort.postMessage({ phase, status: notice.status, newCount: notice.newCount,
      ...(phase === 'catch-up' && {
        fixtureRead: burst.filter(row => row.read).length,
        fixtureUnread: burst.filter(row => !row.read).length,
      }),
    });
    if (pending) {
      await accepted;
      if (!await acknowledgeNotice(file, pending.key, { scope })) throw new Error('Acknowledgment failed');
    }
  }
  if (stage === 0) {
    await tick('baseline', [1, 2, 3]);
    await tick('gap', null);
    await tick('partial-burst', inventory.slice(-25), false);
    return;
  }
  if (stage === 1) return tick('commit', inventory);
  await tick('catch-up', null); // must replay before collecting again
  await tick('replay', [...inventory, 35, 35]);
  await tick('reset', [1, 2], true, '2');
  await tick('post-reset', [1, 2, 3], true, '2');
}

if (!isMainThread) {
  await scan(workerData.file, workerData.stage);
} else {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-monitor-demo-'));
  const file = join(dir, 'checkpoint.json');
  try {
    // Each worker exits completely. Its successor receives no in-memory state.
    for (const stage of [0, 1, 2]) {
      const worker = new Worker(new URL(import.meta.url), { workerData: { file, stage } });
      worker.on('message', event => process.stdout.write(JSON.stringify(event) + '\n', error => {
        if (error) throw error;
        if (event.newCount > 0) worker.postMessage('accepted');
      }));
      const [code] = await once(worker, 'exit');
      if (code !== 0) throw new Error('Synthetic monitor worker failed');
    }
  } finally {
    await rm(file, { force: true });
    await rmdir(dir); // refuse to delete unexpected files
  }
}
