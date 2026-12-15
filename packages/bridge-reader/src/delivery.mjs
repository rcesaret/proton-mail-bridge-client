// Offline lab only. The trusted harness supplies a dedicated private local
// directory and an already-reviewed action. There is no transport callback.
import { createHash, randomBytes } from 'node:crypto'
import { lstat, open, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { claimKeys, receiptFor, snapshot } from './review.mjs'

const MAX_CLAIMS = 4096
const fingerprint = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex')
const MAX_WAITING = 32
const lines = new Map()
const consumed = new WeakSet()
const check = ok => { if (!ok) throw new Error('Unavailable simulation ledger') }

// Reuse the review schema to reject additional fields and take a fresh,
// immutable copy before the first await. This does not decide any proposal.
function mailSnapshot(action) {
  check(action && [Object.prototype, null].includes(Object.getPrototypeOf(action)))
  for (const key of Reflect.ownKeys(action)) {
    const prop = Object.getOwnPropertyDescriptor(action, key)
    check(prop.enumerable && Object.hasOwn(prop, 'value'))
  }
  check(action.kind === 'send' || action.kind === 'draft')
  return snapshot({ cc: [], bcc: [], ...action })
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

// A v1 ledger has no proof of reply identity or batch membership. Reject it,
// preserving all files for owner inspection instead of forgetting old holds.
const checksum = (root, text) => fingerprint(['offline-v2', root, text])
async function load(root) {
  const names = (await readdir(root)).sort()
  if (names.length === 1 && names[0] === 'pending') {
    return { salt: randomBytes(32).toString('hex'), claims: new Map() }
  }
  check(names.length === 3 && names.join('|') === 'claims|pending|seal')
  const text = await read(join(root, 'claims'), 65 * (3 * MAX_CLAIMS + 1))
  check(await read(join(root, 'seal'), 64) === checksum(root, text))
  const [salt, ...entries] = text.split('\n')
  check([salt, ...entries].every(s => /^[0-9a-f]{64}$/.test(s)))
  check(entries.length % 3 === 0 && entries.length <= 3 * MAX_CLAIMS)
  const claims = new Map()
  for (let i = 0; i < entries.length; i += 3) {
    check(i === 0 || entries[i - 3] < entries[i])
    claims.set(entries[i], { nonce: entries[i + 1], mark: entries[i + 2] })
  }
  return { salt, claims }
}

async function commit(root, salt, claims) {
  const rows = [salt]
  for (const key of [...claims.keys()].sort()) {
    const { nonce, mark } = claims.get(key)
    rows.push(key, nonce, mark)
  }
  const text = rows.join('\n')
  for (const [name, value] of [['claims', text], ['seal', checksum(root, text)]]) {
    const temp = join(root, name + '.new')
    await create(temp, value)
    await rename(temp, join(root, name))
  }
  await flushDirectory(root)
}

// Bound queue depth. FIFO within this process. The exclusive file arbitrates
// between workers. Retry only file acquisition, never a simulated handoff.
async function serialized(root, task) {
  const line = lines.get(root) ?? { tail: Promise.resolve(), depth: 0 }
  if (line.depth >= MAX_WAITING) return { status: 'busy' }
  lines.set(root, line)
  line.depth++
  const run = line.tail.then(task)
  line.tail = run.catch(() => {})
  try {
    return await run
  } finally {
    if (--line.depth === 0) lines.delete(root)
  }
}

async function withLedger(directory, mail, operation) {
  check(typeof directory === 'string' && isAbsolute(directory))
  const info = await lstat(directory)
  check(info.isDirectory() && !info.isSymbolicLink())
  check(process.platform === 'win32' || !(info.mode & 0o077))
  const root = await realpath(directory)
  return serialized(root, async () => {
    const lock = join(root, 'pending')
    for (let retry = 0; ; retry++) {
      try {
        await create(lock, randomBytes(32).toString('hex'))
        break
      } catch (error) {
        if (error.code !== 'EEXIST' || retry === 8) throw error
        await delay(Math.min(8 * 2 ** retry, 128))
      }
    }
    // On failure or interruption leave the lock untouched. Never infer that
    // an existing lock is stale or that a missing acknowledgment is a refusal.
    await flushDirectory(root)
    const { salt, claims } = await load(root)
    const ids = claimKeys(mail, salt)
    const mark = (nonce, status) => fingerprint([salt, nonce, status, mail])
    const save = async (nonce, status) => {
      const record = { nonce, mark: mark(nonce, status) }
      for (const id of ids) {
        if (status === 'refused') claims.delete(id)
        else claims.set(id, record)
      }
      await commit(root, salt, claims)
    }
    const result = await operation({ ids, claims, mark, save })
    await unlink(lock)
    await flushDirectory(root)
    return result
  })
}

export async function simulateDelivery(directory, action, outcome = 'accepted', token) {
  let status = 'held'
  try {
    check(['accepted', 'partial', 'refused', 'unknown'].includes(outcome))
    const mail = mailSnapshot(action)
    if (token) {
      check(!consumed.has(token))
      consumed.add(token)
      check(token.kind === mail.kind && token.actionHash === fingerprint(mail))
    }
    const result = await withLedger(directory, mail, async ({ ids, claims, save }) => {
      if (ids.some(id => claims.has(id))) return { status: 'held' }
      if (ids.length + claims.size > MAX_CLAIMS) return { status: 'capacity' }
      if (token && !token.active()) return { status: 'stale' }
      const nonce = randomBytes(32).toString('hex')
      await save(nonce, 'unknown')
      // Only now could handoff occur. If waiting or durable commit consumed
      // the approval deadline, cancel before the simulated receiver runs.
      if (token && !token.active()) {
        await save(nonce, 'refused')
        return { status: 'stale' }
      }
      if (outcome !== 'unknown') await save(nonce, outcome)
      return { status: outcome }
    })
    status = result.status
  } catch { /* Leave unresolved claims in place. Do not expose OS diagnostics. */ }
  return token ? receiptFor(token, status) : Object.freeze({ status, ok: status === 'accepted' })
}

// Offline owner API only, unavailable over MCP or IPC. Inspection returns a
// fresh-batch challenge for an exact unknown handoff. Never infer a refusal
// from age, partial acceptance, missing mail or a retry with fewer recipients.
// A real adapter would require independent proof and a trusted owner channel.
export async function reconcileDelivery(directory, action, decision) {
  try {
    const mail = mailSnapshot(action)
    const choice = decision?.choice
    const challenge = decision?.challenge
    return await withLedger(directory, mail, async ({ ids, claims, mark, save }) => {
      const { nonce } = claims.get(ids[0]) ?? {}
      if (!nonce) return { status: 'held' }
      const expected = mark(nonce, 'unknown')
      if (!ids.every(id => claims.get(id)?.mark === expected)) return { status: 'held' }
      if (decision === undefined) return { status: 'unknown', challenge: expected }
      if (challenge !== expected || !['verified-refusal', 'verified-acceptance'].includes(choice)) {
        return { status: 'held' }
      }
      const refused = choice === 'verified-refusal'
      await save(nonce, refused ? 'refused' : 'accepted')
      return { status: refused ? 'released' : 'confirmed' }
    })
  } catch { return { status: 'held' } }
}
