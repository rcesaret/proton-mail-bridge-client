import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acknowledgeNotice, checkpointStatus, pollMonitor, readCheckpoint, reconcile, reconcileFile } from '../src/monitor.mjs';

const start = Date.parse('2026-11-04T11:00:00Z');
const sample = (tick, uids, extra = {}) => ({
  scope: 'fixture/account-a/inbox', generation: 'generation-a', uids,
  complete: true, at: new Date(start + tick * 1000).toISOString(), ...extra,
});
const now = { now: start + 60_000 };
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-monitor-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'checkpoint.json');
}

test('first observation is silent and a later scan counts every new UID regardless of read flags', () => {
  const first = reconcile(null, sample(0, [30, 10, 30]));
  assert.equal(first.notice.status, 'baseline');
  assert.equal(first.notice.newCount, 0);
  const next = reconcile(first.state, sample(1, [60, 12, 30, 55, 55], { unread: [60] }));
  assert.equal(next.notice.status, 'ok');
  assert.equal(next.notice.newCount, 2);
  assert.equal(next.state.highUid, 60);
  const empty = reconcile(next.state, sample(2, []));
  assert.equal(empty.state.highUid, 60);
  assert.equal(reconcile(empty.state, sample(3, [55, 60])).notice.newCount, 0);
  assert.equal(reconcile(reconcile(null, sample(0, [])).state, sample(1, [1])).notice.newCount, 1);
});

test('incomplete or replayed scans never advance state or claim an empty inbox', () => {
  const prior = reconcile(null, sample(2, [2])).state;
  for (const snapshot of [sample(1, [90]), sample(2, [90]), sample(3, [90], { complete: false }),
    sample(4, [90], { generation: '' }), sample(5, [], { complete: 'true' })]) {
    const outcome = reconcile(prior, snapshot);
    assert.equal(outcome.state, prior);
    assert.equal(outcome.notice.status, 'stale');
    assert.equal(outcome.notice.newCount, null);
    assert.equal(outcome.notice.lastCompleteAt, prior.lastCompleteAt);
  }
  assert.equal(reconcile(null, sample(0, [], { complete: false })).state, null);
  assert.equal(reconcile(prior, sample(6, [90, 91])).notice.newCount, 2);
});

test('UIDVALIDITY change rebases without alerting, scope mismatch never overwrites another folder', () => {
  const first = reconcile(null, sample(0, [5000]));
  const other = { generation: 'generation-b' };
  const reset = reconcile(first.state, sample(1, [1, 2], other));
  assert.equal(reset.notice.status, 'reset');
  assert.equal(reset.notice.newCount, 0);
  assert.equal(reset.state.highUid, 2);
  assert.equal(reconcile(reset.state, sample(2, [1, 2, 3], other)).notice.newCount, 1);
  assert.throws(() => reconcile(reset.state, sample(3, [], { scope: 'other' })), /scope/);
});

test('reject invalid UIDs, malformed checkpoints and ambiguous timestamps', () => {
  for (const uid of [-1, 0, 1.5, 2 ** 32, null, '5', NaN]) {
    assert.throws(() => reconcile(null, sample(0, [uid])), /UID/);
  }
  for (const at of ['not a date', '2026-02-31T00:00:00Z', '2026-02-01T10:11:12']) {
    assert.throws(() => reconcile(null, sample(0, [], { at })), /timestamp/);
  }
  const good = reconcile(null, sample(0, [1])).state;
  for (const bad of [false, {}, { ...good, version: 2 }, { ...good, highUid: -1 }, { ...good, extra: 'x' }]) {
    assert.throws(() => reconcile(bad, sample(2, [4])), /checkpoint/);
  }
});

test('readable age exposes missing checkpoints, an overdue worker and clock rollback', () => {
  const { state } = reconcile(null, sample(0, [1]));
  assert.equal(checkpointStatus(null, now).stale, true);
  assert.equal(checkpointStatus(state, now).ageMs, 60_000);
  assert.equal(checkpointStatus(state, now).stale, false);
  assert.equal(checkpointStatus(state, { ...now, maxAgeMs: 59_999 }).stale, true);
  assert.equal(checkpointStatus(state, { now: start - 1 }).stale, true);
});

test('restart after sleep or outage catches up once without retaining message data or raw names', async t => {
  const file = await fixture(t);
  assert.equal(await readCheckpoint(file), null);
  const first = await reconcileFile(file, () => sample(0, [2, 9]), now);
  const bytes = await readFile(file, 'utf8');
  const offline = await reconcileFile(file, async () => { throw new Error('private data'); }, now);
  assert.equal(offline.notice.reason, 'unavailable');
  assert.deepEqual(offline.state, first.state);
  assert.equal((await reconcileFile(file, () => sample(2, [555], { complete: false }), now)).notice.status, 'stale');
  for (const tick of [2, 3660]) {
    const outcome = await reconcileFile(file, () => sample(tick, [555]), { now: start + 3600_000 });
    assert.equal(outcome.notice.reason, 'clock-or-age');
  }
  assert.equal(await readFile(file, 'utf8'), bytes);
  const scan = sample(3600, [9, 12, 12, 41, 500], { subject: 'private data' });
  const later = { now: start + 3600_000 };
  const result = await reconcileFile(file, prior => {
    assert.equal(prior.highUid, 9);
    return scan;
  }, later);
  assert.equal(result.notice.newCount, 3);
  assert.deepEqual(await readCheckpoint(file), result.state);
  const replay = await reconcileFile(file, () => sample(3601, scan.uids), { now: later.now + 1000 });
  assert.equal(replay.notice.newCount, 0);
  const saved = await readFile(file, 'utf8');
  assert.ok(saved.length < 300);
  assert.doesNotMatch(saved, /account-a|inbox|generation-a|private data|subject|uids/i);
});

test('exclusive lock covers collection, never lets another worker scan, and fails closed after a crash', async t => {
  const file = await fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const run = reconcileFile(file, async () => {
    entered.resolve();
    await release.promise;
    return sample(1, [2]);
  }, now);
  let called = false;
  try {
    await Promise.race([entered.promise, run]);
    await assert.rejects(reconcileFile(file, () => { called = true; }, now), { code: 'ERR_MONITOR_BUSY' });
    assert.equal(called, false);
  } finally {
    release.resolve();
    await run;
  }
  await writeFile(file + '.lock', '', { flag: 'wx' });
  await assert.rejects(reconcileFile(file, () => sample(3, [5]), now), { code: 'ERR_MONITOR_BUSY' });
  assert.equal((await readCheckpoint(file)).highUid, 2);
});

test('damaged and oversized checkpoints are preserved, including after validation errors', async t => {
  const file = await fixture(t);
  for (const bytes of ['{', '{}', 'A'.repeat(1025)]) {
    await writeFile(file, bytes);
    await assert.rejects(reconcileFile(file, () => sample(1, [1]), now), /checkpoint/);
    assert.equal(await readFile(file, 'utf8'), bytes);
    assert.deepEqual(await readdir(join(file, '..')), ['checkpoint.json']);
  }
});

const scan = (tick, uids, extra = {}) => () => sample(tick, uids, {
  generationAfter: 'generation-a', ...extra,
});

test('durable counts survive interruption before delivery and duplicate delivery before acknowledgment', async t => {
  const file = await fixture(t);
  const initial = await pollMonitor(file, scan(0, [3]), now);
  assert.equal(initial.pending, null);
  const result = await pollMonitor(file, scan(1, [3, 8, 21, 21, 99], { subject: 'private' }), now);
  assert.equal(result.replayed, false);
  assert.equal(result.pending.newCount, 3);
  assert.deepEqual(Object.keys(result.pending).sort(), ['key', 'newCount']);
  const bytes = await readFile(file, 'utf8');
  const saved = JSON.parse(bytes);
  assert.equal(saved.state.highUid, 99);
  assert.deepEqual(saved.pending, result.pending);
  assert.doesNotMatch(bytes, /account-a|inbox|generation-a|private|subject|uids/i);

  // Worker lost after commit. No state passed to the next poll.
  let called = 0;
  const later = () => { called++; return scan(2, [100])(); };
  const recovered = await pollMonitor(file, later, now);
  assert.equal(recovered.replayed, true);
  assert.deepEqual(recovered.pending, result.pending);
  assert.equal(await acknowledgeNotice(file, 'wrong-key'), false);
  await assert.rejects(reconcileFile(file, later, now), /pollMonitor/);

  // Idempotent receiver accepted the count but the worker stopped before ACK.
  const receiver = new Map();
  const accept = ({ key, newCount }) => receiver.set(key, newCount);
  accept(recovered.pending);
  const retried = await pollMonitor(file, later, { now: start + 86400_000 });
  assert.equal(retried.replayed, true);
  accept(retried.pending);
  assert.equal(receiver.size, 1);
  assert.equal(called, 0);
  assert.equal(await readFile(file, 'utf8'), bytes);
  assert.equal(await acknowledgeNotice(file, retried.pending.key), true);
  assert.equal(await acknowledgeNotice(file, retried.pending.key), false);

  const next = await pollMonitor(file, later, now);
  assert.equal(called, 1);
  assert.equal(next.pending.newCount, 1);
  assert.notEqual(next.pending.key, retried.pending.key);
  assert.equal(await acknowledgeNotice(file, retried.pending.key), false);
  assert.equal(await acknowledgeNotice(file, next.pending.key), true);
  assert.equal((await pollMonitor(file, scan(3, [100, 99]), now)).pending, null);
});

test('cap, gap and generation changes during inventory cannot silently advance the watermark', async t => {
  const file = await fixture(t);
  await reconcileFile(file, scan(0, [1, 50]), now); // adopt a v1 baseline safely
  const original = await readFile(file, 'utf8');
  const limited = { ...now, maxUids: 2 };
  for (const [collect, reason] of [
    [scan(1, [51, 52, 53]), 'capped'],
    [scan(2, [51], { capped: true }), 'capped'],
    [scan(3, [51], { complete: false }), 'incomplete'],
    [scan(4, [51], { generationAfter: 'generation-b' }), 'generation-changed'],
    [scan(5, [51], { generationAfter: undefined }), 'missing-generation'],
    [() => { throw new Error('offline'); }, 'unavailable'],
  ]) {
    const result = await pollMonitor(file, collect, limited);
    assert.equal(result.notice.reason, reason);
    assert.equal(result.pending, null);
    assert.equal(await readFile(file, 'utf8'), original);
  }
  const both = { generation: 'generation-b', generationAfter: 'generation-b' };
  const reset = await pollMonitor(file, scan(6, [1, 2], both), limited);
  assert.equal(reset.notice.status, 'reset');
  assert.equal(reset.pending, null);
  const reused = await pollMonitor(file, scan(7, [2, 50], both), limited);
  assert.equal(reused.pending.newCount, 1);
});

test('owner identity is visible while scanning, and overlapping delivery and acknowledgment are refused', async t => {
  const file = await fixture(t);
  let owner;
  const first = await pollMonitor(file, async () => {
    owner = JSON.parse(await readFile(file + '.lock', 'utf8'));
    await assert.rejects(pollMonitor(file, scan(1, [2]), now), { code: 'ERR_MONITOR_BUSY' });
    await assert.rejects(acknowledgeNotice(file, 'irrelevant'), { code: 'ERR_MONITOR_BUSY' });
    return scan(0, [1])();
  }, now);
  assert.equal(first.notice.status, 'baseline');
  assert.equal(owner.pid, process.pid);
  assert.ok(Number.isInteger(owner.threadId));
  assert.ok(Number.isFinite(Date.parse(owner.acquiredAt)));
});

test('invalid pending entries are rejected before collection and never acknowledged', async t => {
  const file = await fixture(t);
  const { state } = reconcile(null, sample(0, [10]));
  for (const pending of [{ key: 'bad', newCount: 1 }, { key: 'bad', newCount: 0 }, { subject: 'private' }]) {
    const bytes = JSON.stringify({ version: 2, state, pending });
    await writeFile(file, bytes);
    await assert.rejects(pollMonitor(file, scan(1, [20]), now), /pending/);
    await assert.rejects(acknowledgeNotice(file, 'bad'), /pending/);
    assert.equal(await readFile(file, 'utf8'), bytes);
  }
});
