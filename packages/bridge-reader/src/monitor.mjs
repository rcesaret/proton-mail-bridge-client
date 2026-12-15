/**
 * Counts newly observed IMAP UIDs in one account/folder, independent of read flags.
 * The caller supplies ALL current UIDs or one certified interval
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
const validBound = uid => uid === 0 || validUid(uid);
const validIdentity = value => typeof value === 'string' && value.isWellFormed() && !!value.trim();

function scopeKey(scope) {
  if (!validIdentity(scope)) throw new TypeError('Missing monitor scope');
  return digest(scope);
}

function requireScope(actual, expected) {
  if (actual !== expected) throw new Error('Checkpoint belongs to a different scope');
}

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
      !validBound(state.highUid) ||
      new Date(timestamp(state.lastCompleteAt)).toISOString() !== state.lastCompleteAt) {
    throw new TypeError('Invalid monitor checkpoint');
  }
}

function stale(state, reason) {
  return { state, notice: { status: 'stale', newCount: null, lastCompleteAt: state?.lastCompleteAt ?? null, reason } };
}

/**
 * Pure transition. previous is null or the last returned state.
 * snapshot = {scope, generation, generationAfter, uids, coverage:'full', complete, at}.
 * Scope identifies the account AND folder. Generation is the opaque, nonempty
 * UIDVALIDITY string, checked both before and after collection.
 * Only status 'ok' with newCount > 0 warrants a new-mail alert. 'reset' means a
 * generation gap with unknown arrivals. 'stale' never advances the checkpoint.
 */
export function reconcile(previous, snapshot) {
  return transition(previous, snapshot);
}

// The floor only has meaning in the generation that assigned those UIDs.
function floorFor(state, generationHash) {
  return state?.generationHash === generationHash ? state.highUid : 0;
}

// Use the original certified target on resume, regardless of new arrivals.
// A changed UIDVALIDITY starts a complete baseline from UID 1.
function rangeFor(previous, progress, generation, upperUid, cap) {
  if (!validIdentity(generation) || !validBound(upperUid)) {
    throw new TypeError('Invalid monitor range');
  }
  const hash = digest(generation);
  const resume = progress?.checkpoint.generationHash === hash;
  const afterUid = resume ? progress.checkpoint.highUid : floorFor(previous, hash);
  const target = resume ? progress.upperUid : upperUid;
  if (upperUid < target || target < afterUid) throw new TypeError('Regressed monitor range');
  return Object.freeze({ afterUid, throughUid: Math.min(afterUid + cap, target), upperUid: target });
}

function transition(previous, snapshot, cap = null, progress = null) {
  const prior = previous ?? null;
  if (prior !== null) validateState(prior);
  const { scope, generation, uids, complete, at, coverage } = snapshot;
  const scopeHash = scopeKey(scope);
  if (prior) requireScope(prior.scopeHash, scopeHash);
  if (snapshot.capped !== undefined && snapshot.capped !== false) return stale(prior, 'capped');
  if (complete !== true) return stale(prior, 'incomplete');
  if (!validIdentity(generation) || !validIdentity(snapshot.generationAfter)) return stale(prior, 'missing-generation');
  if (snapshot.generationAfter !== generation) return stale(prior, 'generation-changed');
  const ms = timestamp(at);
  const latest = progress?.checkpoint ?? prior;
  if (latest && ms <= Date.parse(latest.lastCompleteAt)) return stale(prior, 'out-of-order');
  if (!Array.isArray(uids)) throw new TypeError('Expected an array of UIDs');

  const generationHash = digest(generation);
  const status = !prior ? 'baseline' : prior.generationHash !== generationHash ? 'reset' : 'ok';
  // Within a generation, an expunge cannot make a UID available for reuse.
  const resume = progress?.checkpoint.generationHash === generationHash;
  // A newer baseline is already in progress. A late response from the old
  // generation cannot replace that work or create an alert.
  if (progress && !resume && status === 'ok') return stale(prior, 'generation-regressed');
  const floor = resume ? progress.checkpoint.highUid : floorFor(prior, generationHash);
  const ranged = coverage !== 'full';
  if (ranged) {
    if (!cap || !coverage || typeof coverage !== 'object') return stale(prior, 'missing-coverage');
    const { afterUid, throughUid, upperUid } = coverage;
    if (afterUid !== floor) return stale(prior, status === 'ok' ? 'range-gap' : 'baseline-required');
    if (!validBound(throughUid) || !validBound(upperUid) || throughUid > upperUid ||
        throughUid < floor || throughUid - floor > cap || (throughUid === floor && upperUid !== floor) ||
        (resume && upperUid !== progress.upperUid)) return stale(prior, 'invalid-range');
  } else if (resume) {
    return stale(prior, 'resume-required');
  }
  const observed = new Set();
  let highUid = ranged ? coverage.throughUid : floor;
  for (const uid of uids) {
    if (!validUid(uid)) throw new TypeError('Invalid IMAP UID');
    if (ranged && (uid <= floor || uid > highUid)) return stale(prior, 'outside-range');
    if (status === 'ok' && uid > floor) observed.add(uid);
    if (uid > highUid) highUid = uid;
  }
  const lastCompleteAt = new Date(ms).toISOString();
  const state = { version: 1, scopeHash, generationHash, highUid, lastCompleteAt };
  const newCount = (resume ? progress.newCount : 0) + observed.size;
  if (ranged && highUid < coverage.upperUid) {
    return {
      state: prior,
      progress: { checkpoint: state, upperUid: coverage.upperUid, newCount },
      notice: { status: 'collecting', newCount: null, lastCompleteAt: prior?.lastCompleteAt ?? null },
    };
  }
  return { state, notice: { status, newCount, lastCompleteAt } };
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

/** A v3 staging record holds the old watermark until every interval is certified. */
function validateRecord(record) {
  if (record?.version === 1) {
    validateState(record);
    return { version: 1, state: record, pending: null };
  }
  if (record?.version === 3) {
    const { state, progress } = record;
    if (Object.keys(record).sort().join(',') !== 'progress,state,version' ||
        !progress || Object.keys(progress).sort().join(',') !== 'checkpoint,newCount,upperUid') {
      throw new Error('Invalid monitor checkpoint');
    }
    if (state !== null) validateState(state);
    const { checkpoint, newCount, upperUid } = progress;
    validateState(checkpoint);
    const floor = floorFor(state, checkpoint.generationHash);
    if (!validUid(upperUid) || checkpoint.highUid >= upperUid || checkpoint.highUid <= floor ||
        !validBound(newCount) || newCount > checkpoint.highUid - floor ||
        (state?.generationHash !== checkpoint.generationHash && newCount !== 0) ||
        (state && (state.scopeHash !== checkpoint.scopeHash || state.lastCompleteAt >= checkpoint.lastCompleteAt))) {
      throw new Error('Invalid monitor progress');
    }
    return record;
  }
  if (record?.version !== 2 || Object.keys(record).sort().join(',') !== 'pending,state,version') {
    throw new Error('Invalid monitor checkpoint');
  }
  validateState(record.state);
  const item = record.pending;
  if (item !== null && (!item || Object.keys(item).sort().join(',') !== 'key,newCount' ||
      typeof item.key !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(item.key) ||
      !validUid(item.newCount) || item.newCount > record.state.highUid)) {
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

async function check(previous, collect, options, expectedScope, progress) {
  const cap = expectedScope ? options.maxUids ?? MAX_SCAN_UIDS : null;
  if (expectedScope && (!Number.isInteger(cap) || cap < 1 || cap > MAX_SCAN_UIDS)) {
    throw new RangeError('Invalid monitor UID cap');
  }
  let snapshot;
  try {
    const plan = expectedScope ? (generation, upperUid) =>
      rangeFor(previous, progress, generation, upperUid, cap) : undefined;
    snapshot = await collect(previous && Object.freeze({ ...previous }), plan);
  } catch {
    return stale(previous, 'unavailable');
  }
  if (expectedScope) requireScope(scopeKey(snapshot?.scope), expectedScope);
  if (expectedScope && snapshot.complete === true && snapshot.uids?.length > cap) return stale(previous, 'capped');
  const result = transition(previous, snapshot, cap, progress);
  if (result.notice.status !== 'stale' && checkpointStatus(result.progress?.checkpoint ?? result.state, options).stale) {
    return stale(previous, 'clock-or-age');
  }
  return result;
}

/** Legacy checkpoint only. Never silently downgrade a durable monitor. */
export async function reconcileFile(file, collect, options) {
  return withOwner(file, async (record, save) => {
    if (record && record.version !== 1) throw new Error('Use pollMonitor for a durable monitor checkpoint');
    const result = await check(record?.state ?? null, collect, options);
    if (result.notice.status !== 'stale') await save(result.state);
    return result;
  });
}

/**
 * pollMonitor(file, async (previous, plan) => snapshot, {scope, now?, maxAgeMs?, maxUids?})
 * Scope must come from the worker configuration independently of the collector.
 * Each complete scan requires generation (before) and generationAfter (after).
 * Use coverage:'full' only for a complete folder inventory. For bounded work call
 * coverage = plan(generation, highestAssignedUid) and return ALL UIDs in
 * (coverage.afterUid, coverage.throughUid]. Use a certified server high-water
 * mark, never a predicted future UID. Re-poll on 'collecting'. New arrivals
 * beyond the frozen upperUid are handled on the next cycle. Intermediate
 * results have no pending notice, even on restart or generation change.
 * Set capped:true for a truncated result, even if its length is within maxUids.
 * A generation change or limit violation during a scan never advances state.
 * Return {state, notice, pending, replayed, freshness}. Only send pending = {key,newCount}
 * to the receiver. Its key is stable across restarts. Retry pending before any
 * later scan, even when the original inventory has aged. Acknowledge only
 * after acceptance. The receiver must deduplicate by key for at-least-once
 * delivery. Replays describe the original scan, not current inbox freshness.
 */
export async function pollMonitor(file, collect, options) {
  const expected = scopeKey(options?.scope);
  return withOwner(file, async (record, save) => {
    if (record) requireScope((record.state ?? record.progress.checkpoint).scopeHash, expected);
    if (record?.pending) {
      const { state, pending } = record;
      const freshness = checkpointStatus(state, options);
      const notice = { status: 'replay', newCount: pending.newCount, lastCompleteAt: state.lastCompleteAt };
      return { state, notice, pending, replayed: true, freshness };
    }
    const { state, notice, progress } = await check(record?.state ?? null, collect, options, expected, record?.progress);
    const pending = notice.newCount > 0 ? { key: randomUUID(), newCount: notice.newCount } : null;
    const freshness = checkpointStatus(state, options);
    if (progress) await save({ version: 3, state, progress });
    else if (notice.status !== 'stale') await save({ version: 2, state, pending });
    return { state, notice, pending, replayed: false, freshness };
  });
}

/** Only the exact currently pending key can clear a notice. Late or duplicate acknowledgments return false. */
export async function acknowledgeNotice(file, key, options) {
  const expected = scopeKey(options?.scope);
  return withOwner(file, async (record, save) => {
    if (record) requireScope((record.state ?? record.progress.checkpoint).scopeHash, expected);
    if (!record?.pending || record.pending.key !== key) return false;
    await save({ ...record, pending: null });
    return true;
  });
}
