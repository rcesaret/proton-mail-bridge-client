// Offline lab only. The trusted harness supplies a dedicated private local
// directory and an already-reviewed action. There is no transport callback.
import { createHash, randomBytes } from 'node:crypto'
import { lstat, open, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { createReviewQueue } from './review.mjs'

const MAX_CLAIMS = 4096
const fingerprint = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex')
const result = status => Object.freeze({ status, ok: status === 'accepted' })
const check = ok => { if (!ok) throw new Error('Unavailable simulation ledger') }

// Reuse the review schema to reject additional fields and take a fresh,
// immutable copy before the first await. This does not decide any proposal.
function snapshot(action) {
  check(action && [Object.prototype, null].includes(Object.getPrototypeOf(action)))
  for (const key of Reflect.ownKeys(action)) {
    const prop = Object.getOwnPropertyDescriptor(action, key)
    check(prop.enumerable && Object.hasOwn(prop, 'value'))
  }
  check(action.kind === 'send' || action.kind === 'draft')
  const q = createReviewQueue()
  return q.review(q.propose({ cc: [], bcc: [], ...action }).id).action
}

async function flushDirectory(directory) {
  // Node cannot fsync a directory handle on Windows. The simulation covers
  // process interruption, not power loss or a hostile filesystem owner.
  if (process.platform === 'win32') return
  const dir = await open(directory, 'r')
  try { await dir.sync() } finally { await dir.close() }
}

async function create(path, text) {
  const file = await open(path, 'wx', 0o600)
  try {
    await file.writeFile(text, 'utf8')
    await file.sync()
  } finally { await file.close() }
}

async function read(path, limit) {
  const info = await lstat(path)
  check(info.isFile() && info.nlink === 1 && info.size <= limit)
  check(process.platform === 'win32' || !(info.mode & 0o077))
  return readFile(path, 'utf8')
}

const checksum = (root, text) => fingerprint(['offline-v1', root, text])
async function load(root) {
  const names = (await readdir(root)).sort()
  if (names.length === 1 && names[0] === 'pending') {
    return { salt: randomBytes(32).toString('hex'), claims: new Set() }
  }
  check(names.length === 3 && names.join('|') === 'claims|pending|seal')
  const text = await read(join(root, 'claims'), 65 * (MAX_CLAIMS + 1))
  check(await read(join(root, 'seal'), 64) === checksum(root, text))
  const [salt, ...entries] = text.split('\n')
  check([salt, ...entries].every(s => /^[0-9a-f]{64}$/.test(s)))
  check(entries.every((s, i) => i === 0 || entries[i - 1] < s))
  return { salt, claims: new Set(entries) }
}

async function commit(root, salt, claims) {
  const text = [salt, ...[...claims].sort()].join('\n')
  for (const [name, value] of [['claims', text], ['seal', checksum(root, text)]]) {
    const temp = join(root, name + '.new')
    await create(temp, value)
    await rename(temp, join(root, name))
  }
  await flushDirectory(root)
}

/**
 * The exclusive pending file spans validation, claim and simulated result.
 * It is deliberately left in place on interruption or inconsistent state.
 * Never automatically remove a stale claim. Restoring or deleting BOTH
 * files is outside this unkeyed corruption check's guarantees.
 */
export async function simulateDelivery(directory, action, outcome = 'accepted') {
  try {
    check(['accepted', 'partial', 'refused', 'unknown'].includes(outcome))
    const mail = snapshot(action)
    check(typeof directory === 'string' && isAbsolute(directory))
    const info = await lstat(directory)
    check(info.isDirectory() && !info.isSymbolicLink())
    check(process.platform === 'win32' || !(info.mode & 0o077))
    const root = await realpath(directory)
    const lock = join(root, 'pending')
    await create(lock, randomBytes(32).toString('hex'))
    await flushDirectory(root)
    const { salt, claims } = await load(root)
    // Bind each envelope recipient separately. A retry may reorder, drop,
    // add, or change the To/Cc/Bcc position of an already-claimed address.
    const message = fingerprint([salt, mail.kind, mail.from.toLowerCase(),
      mail.subject.normalize('NFC'), mail.body.replaceAll('\r\n', '\n').normalize('NFC')])
    const ids = [...mail.to, ...mail.cc, ...mail.bcc].map(recipient =>
      fingerprint([message, recipient.toLowerCase()]))
    let status = 'held'
    if (!ids.some(id => claims.has(id)) && claims.size + ids.length <= MAX_CLAIMS) {
      for (const id of ids) claims.add(id)
      await commit(root, salt, claims)
      // Simulated handoff occurs only after every recipient is claimed.
      // Partial and unknown outcomes conservatively retain the entire batch.
      status = outcome
      if (status === 'refused') {
        for (const id of ids) claims.delete(id)
        await commit(root, salt, claims)
      }
    }
    await unlink(lock)
    await flushDirectory(root)
    return result(status)
  } catch {
    // No raw OS errors, paths, or mailbox data cross the lab boundary.
    return result('held')
  }
}
