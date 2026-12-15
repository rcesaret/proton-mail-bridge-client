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

const MAX_UID = 0xffff_ffff;
const MAX_STATE_BYTES = 1024;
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
  if (complete !== true) return stale(prior, 'incomplete');
  if (typeof generation !== 'string' || !generation.trim()) return stale(prior, 'missing-generation');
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

/** Read the last successful checkpoint. Corrupt data must never become a new baseline. */
export async function readCheckpoint(file) {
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
    validateState(state);
    return state;
  } finally {
    await handle.close();
  }
}

async function commit(file, state) {
  const temp = file + '.' + randomUUID() + '.tmp';
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(state) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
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

/**
 * await reconcileFile(file, async previous => snapshot, {now, maxAgeMs}?)
 * One checkpoint per scope in a pre-existing private, local directory. Protect
 * the directory with OS ACLs. The exclusive lock spans collection and commit.
 * A crash can strand file.lock. Verify the owner stopped before manual removal.
 * A rejected collector reports stale without logging its potentially sensitive
 * error. State/lock/I/O errors throw and must be surfaced as failures. Emission
 * after commit is best effort, not transactional delivery to an alert receiver.
 */
export async function reconcileFile(file, collect, options) {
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
  try {
    const previous = await readCheckpoint(target);
    let snapshot;
    try {
      snapshot = await collect(previous && Object.freeze({ ...previous }));
    } catch {
      return stale(previous, 'unavailable');
    }
    const result = reconcile(previous, snapshot);
    if (result.notice.status === 'stale') return result;
    if (checkpointStatus(result.state, options).stale) return stale(previous, 'clock-or-age');
    await commit(target, result.state);
    return result;
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}
