import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

test('simulated monitor restarts on disk, preserves coverage through a gap and leaves no files', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'monitor-cli-test-'));
  t.after(() => rmdir(temp));
  const script = fileURLToPath(new URL('../scripts/monitor.mjs', import.meta.url));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [script], {
    cwd: temp, windowsHide: true, timeout: 10_000,
    env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp },
  });
  assert.equal(stderr, '');
  assert.deepEqual(stdout.trim().split(/\r?\n/).map(line => JSON.parse(line)), [
    { phase: 'baseline', status: 'baseline', newCount: 0 },
    { phase: 'gap', status: 'stale', newCount: null },
    { phase: 'partial-burst', status: 'stale', newCount: null },
    { phase: 'catch-up', status: 'replay', newCount: 32, fixtureRead: 16, fixtureUnread: 16 },
    { phase: 'replay', status: 'ok', newCount: 0 },
    { phase: 'reset', status: 'reset', newCount: 0 },
    { phase: 'post-reset', status: 'ok', newCount: 1 },
  ]);
  assert.deepEqual(await readdir(temp), []);
});
