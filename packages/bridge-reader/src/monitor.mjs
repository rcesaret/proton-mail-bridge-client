/**
 * Counts newly observed IMAP UIDs in one account/folder, independent of read flags.
 * The caller supplies ALL current UIDs (or all above the previous high-water mark),
 * obtained under one stable UIDVALIDITY. Never pass an UNSEEN or truncated result
 * as complete. Mail that disappeared between scans cannot be recovered here.
 * This module never reads messages, starts a scheduler or delivers notifications.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { threadId } from 'node:worker_threads';

const MAX_UID = 0xffff_ffff;
const MAX_STATE_BYTES = 1024;
const MAX_SCAN_UIDS = 100_000;
const digest = value => createHash('sha256').update(value).digest('hex');
const validUid = uid => Number.isInteger(uid) && uid >= 1 && uid <= MAX_UID;

function timestamp(value) {
  // Require a timezone. Date.parse alone silently normalizes e.g. February 31.
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new TypeError('Invalid monitor timestamp');
  }
  const day = new Date(value.slice(0, 10) + 'T00:00:00Z');
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || !Number.isFinite(+day) || day.toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw new TypeError('Invalid monitor timestamp');
  }
  return ms;
}

function validateState(state) {
  const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (!state || Object.keys(state).sort().join(',') !== 'generationHash,highUid,lastCompleteAt,scopeHash,version' ||
      state.version !== 1 || !hex(state.generationHash) || !hex(state.scopeHash) ||
      !(state.highUid === 0 || validUid(state.highUid)) ||
      new Date(timestamp(state.lastCompleteAt)).toISOString() !== state.lastCompleteAt) {
    throw new TypeError('Invalid monitor checkpoint');
  }
}

function stale(state, reason) {
  return { state, notice: { status: 'stale', newCount: null, lastCompleteAt: state?.lastCompleteAt ?? null, reason } };
}

/**
 * Pure transition. previous is null or the last returned state.
 * snapshot = {scope, generation, uids, complete, at}, where scope identifies the
 * account AND folder and generation is the opaque, nonempty UIDVALIDITY string.
 * Only status 'ok' with newCount > 0 warrants a new-mail alert. 'reset' means a
 * generation gap with unknown arrivals. 'stale' never advances the checkpoint.
 */
export function reconcile(previous, snapshot) {
  const prior = previous ?? null;
  if (prior !== null) validateState(prior);
  const { scope, generation, uids, complete, at } = snapshot;
  if (typeof scope !== 'string' || !scope.trim()) throw new TypeError('Missing monitor scope');
  const scopeHash = digest(scope);
  if (prior && prior.scopeHash !== scopeHash) throw new Error('Checkpoint belongs to a different scope');
  if (snapshot.capped !== undefined && snapshot.capped !== false) return stale(prior, 'capped');
  if (complete !== true) return stale(prior, 'incomplete');
  if (typeof generation !== 'string' || !generation.trim()) return stale(prior, 'missing-generation');
  if (snapshot.generationAfter !== undefined && snapshot.generationAfter !== generation) {
    return stale(prior, 'generation-changed');
  }
  const ms = timestamp(at);
  if (prior && ms <= Date.parse(prior.lastCompleteAt)) return stale(prior, 'out-of-order');
  if (!Array.isArray(uids)) throw new TypeError('Expected an array of UIDs');

  const generationHash = digest(generation);
  const status = !prior ? 'baseline' : prior.generationHash !== generationHash ? 'reset' : 'ok';
  // Within a generation, an expunge cannot make a UID available for reuse.
  const floor = status === 'ok' ? prior.highUid : 0;
  const observed = new Set();
  let highUid = floor;
  for (const uid of uids) {
    if (!validUid(uid)) throw new TypeError('Invalid IMAP UID');
    if (status === 'ok' && uid > floor) observed.add(uid);
    if (uid > highUid) highUid = uid;
  }
  const lastCompleteAt = new Date(ms).toISOString();
  const state = { version: 1, scopeHash, generationHash, highUid, lastCompleteAt };
  return { state, notice: { status, newCount: observed.size, lastCompleteAt } };
}

/** Evaluate age independently of the worker. now and maxAgeMs are milliseconds. */
export function checkpointStatus(state, { now = Date.now(), maxAgeMs = 15 * 60_000 } = {}) {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0) {
    throw new TypeError('Invalid monitor clock or age limit');
  }
  if (state == null) return { stale: true, ageMs: null, lastCompleteAt: null };
  validateState(state);
  const ageMs = now - Date.parse(state.lastCompleteAt);
  return { stale: ageMs < 0 || ageMs > maxAgeMs, ageMs, lastCompleteAt: state.lastCompleteAt };
}

/** The v2 record holds a v1 checkpoint and at most one outstanding count. */
function validateRecord(record) {
  if (record?.version === 1) {
    validateState(record);
    return { version: 1, state: record, pending: null };
  }
  if (record?.version !== 2 || Object.keys(record).sort().join(',') !== 'pending,state,version') {
    throw new Error('Invalid monitor checkpoint');
  }
  validateState(record.state);
  const item = record.pending;
  if (item !== null && (!item || Object.keys(item).sort().join(',') !== 'key,newCount' ||
      typeof item.key !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(item.key) ||
      !validUid(item.newCount) || item.newCount > Math.min(MAX_SCAN_UIDS, record.state.highUid))) {
    throw new Error('Invalid pending monitor notice');
  }
  return record;
}

async function readRecord(file) {
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile() || info.size > MAX_STATE_BYTES || info.nlink !== 1) throw new Error('Unsafe checkpoint file');
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const buffer = Buffer.alloc(MAX_STATE_BYTES + 1);
    let size = 0;
    while (size <= MAX_STATE_BYTES) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > MAX_STATE_BYTES) throw new Error('Oversized checkpoint file');
    let state;
    try {
      state = JSON.parse(buffer.toString('utf8', 0, size));
    } catch {
      throw new Error('Unreadable monitor checkpoint');
    }
    return validateRecord(state);
  } finally {
    await handle.close();
  }
}

/** Last completed inventory. Use pollMonitor to recover any undelivered count. */
export async function readCheckpoint(file) {
  return (await readRecord(file))?.state ?? null;
}

async function commit(file, state, assertOwner) {
  const temp = file + '.' + randomUUID() + '.tmp';
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(state) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await assertOwner();
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  // Windows cannot fsync a directory using this API. Never replace via delete/copy.
  if (process.platform !== 'win32') {
    const dir = await open(dirname(file), 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  }
}

// Use a private local directory, one file per account/folder. Protect with OS
// ACLs. Never steal a lock based on age. After a hard crash inspect the owner
// record and verify that the worker is gone before manually clearing the lock.
async function withOwner(file, run) {
  const target = resolve(file);
  if (!(await lstat(dirname(target))).isDirectory()) throw new Error('Invalid checkpoint directory');
  const lockPath = target + '.lock';
  let lock;
  try {
    lock = await open(lockPath, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') throw Object.assign(new Error('Monitor lock exists'), { code: 'ERR_MONITOR_BUSY' });
    throw error;
  }
  const assertOwner = async () => {
    const held = await lock.stat({ bigint: true });
    const named = await lstat(lockPath, { bigint: true });
    if (!named.isFile() || named.ino !== held.ino || named.dev !== held.dev) {
      throw new Error('Monitor lock ownership changed');
    }
  };
  try {
    const owner = { pid: process.pid, threadId, acquiredAt: new Date().toISOString() };
    await lock.writeFile(JSON.stringify(owner) + '\n');
    await lock.sync();
    return await run(await readRecord(target), record => commit(target, record, assertOwner));
  } finally {
    try { await assertOwner(); } finally { await lock.close(); }
    await unlink(lockPath);
  }
}

async function check(previous, collect, options, durable) {
  let snapshot;
  try {
    snapshot = await collect(previous && Object.freeze({ ...previous }));
  } catch {
    return stale(previous, 'unavailable');
  }
  if (durable && snapshot?.complete === true) {
    const cap = options?.maxUids ?? MAX_SCAN_UIDS;
    if (!Number.isInteger(cap) || cap < 1 || cap > MAX_SCAN_UIDS) throw new RangeError('Invalid monitor UID cap');
    if (snapshot.uids?.length > cap) return stale(previous, 'capped');
    if (snapshot.generationAfter === undefined) return stale(previous, 'missing-generation');
  }
  const result = reconcile(previous, snapshot);
  if (result.notice.status !== 'stale' && checkpointStatus(result.state, options).stale) {
    return stale(previous, 'clock-or-age');
  }
  return result;
}

/** Legacy checkpoint only. Never silently downgrade a durable monitor. */
export async function reconcileFile(file, collect, options) {
  return withOwner(file, async (record, save) => {
    if (record?.version === 2) throw new Error('Use pollMonitor for a durable monitor checkpoint');
    const result = await check(record?.state ?? null, collect, options, false);
    if (result.notice.status !== 'stale') await save(result.state);
    return result;
  });
}

/**
 * pollMonitor(file, async previous => snapshot, {now, maxAgeMs, maxUids}?)
 * requires generation (before) and generationAfter (after) on complete scans.
 * Set capped:true for a truncated result, even if its length is within maxUids.
 * A generation change or limit violation during a scan never advances state.
 * Return {state, notice, pending, replayed}. Only send pending = {key,newCount}
 * to the receiver. Its key is stable across restarts. Retry pending before any
 * later scan, even when the original inventory has aged. Acknowledge only
 * after acceptance. The receiver must deduplicate by key for at-least-once
 * delivery. Replays describe the original scan, not current inbox freshness.
 */
export async function pollMonitor(file, collect, options) {
  return withOwner(file, async (record, save) => {
    if (record?.pending) {
      const { state, pending } = record;
      const notice = { status: 'ok', newCount: pending.newCount, lastCompleteAt: state.lastCompleteAt };
      return { state, notice, pending, replayed: true };
    }
    const result = await check(record?.state ?? null, collect, options, true);
    const pending = result.notice.newCount > 0 ? { key: randomUUID(), newCount: result.notice.newCount } : null;
    if (result.notice.status !== 'stale') await save({ version: 2, state: result.state, pending });
    return { ...result, pending, replayed: false };
  });
}

/** Only the exact currently pending key can clear a notice. Late or duplicate acknowledgments return false. */
export async function acknowledgeNotice(file, key) {
  return withOwner(file, async (record, save) => {
    if (!record?.pending || record.pending.key !== key) return false;
    await save({ ...record, pending: null });
    return true;
  });
}
