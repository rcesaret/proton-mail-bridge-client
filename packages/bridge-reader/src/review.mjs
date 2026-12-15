// Simulation only. The MCP adapter gets propose alone. The trusted local
// console owns review, decide, and the fake-mailbox callback. A digest binds
// what was reviewed, it does not authenticate the person at the console.
import { createHash, randomUUID } from 'node:crypto'

const TTL_MS = 300_000
const MAX_PENDING = 32
const MAX_SEND_HOLDS = 256
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const invalid = (code = 'INVALID_ACTION') => { throw Object.assign(new Error(code), { code }) }

// Accept only JSON data properties. Make a new object in fixed field order.
function exact(value, fields, code = 'INVALID_ACTION') {
  if (!value || typeof value !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).length !== fields.length) invalid(code)
  for (const key of fields) {
    const prop = Object.getOwnPropertyDescriptor(value, key)
    if (!prop?.enumerable || !Object.hasOwn(prop, 'value')) invalid(code)
  }
}

function cleanString(value, maxBytes, multiline = false) {
  if (typeof value !== 'string' || value.length > maxBytes ||
      Buffer.byteLength(value) > maxBytes) invalid()
  // Reject terminal controls, invisible direction changes, and unpaired
  // surrogates. Preserve the exact line endings in the approved body.
  const oneLine = multiline ? value.replace(/\r?\n|\t/g, '') : value
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(oneLine)) invalid()
  return value
}

function address(value) {
  cleanString(value, 254)
  const [local, domain, extra] = value.split('@')
  if (extra !== undefined || !domain || !local || local.length > 64 ||
      !local.split('.').every(atom => /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+$/.test(atom)) ||
      !domain.includes('.') || !domain.split('.').every(label =>
        /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))) invalid()
  return value
}

function list(values, check) {
  if (!Array.isArray(values) || values.length > 50 ||
      Reflect.ownKeys(values).length !== values.length + 1) invalid()
  const copied = []
  for (let i = 0; i < values.length; i++) {
    const prop = Object.getOwnPropertyDescriptor(values, i)
    if (!prop?.enumerable || !Object.hasOwn(prop, 'value')) invalid()
    copied.push(check(prop.value))
  }
  return Object.freeze(copied)
}

export function snapshot(input) {
  const kind = input && Object.getOwnPropertyDescriptor(input, 'kind')?.value
  if (kind === 'draft' || kind === 'send') {
    const reply = Object.hasOwn(input, 'replySource')
    exact(input, ['kind', 'from', 'to', 'cc', 'bcc', 'subject', 'body', ...(reply ? ['replySource'] : [])])
    // Only the session derives this stable source key. No MCP argument can supply it.
    if (reply && (typeof input.replySource !== 'string' || !/^[0-9a-f]{64}$/.test(input.replySource))) invalid()
    const to = list(input.to, address)
    const cc = list(input.cc, address)
    const bcc = list(input.bcc, address)
    const recipients = [...to, ...cc, ...bcc]
    if (!to.length || recipients.length > 50 ||
        new Set(recipients.map(s => s.toLowerCase())).size !== recipients.length) invalid()
    return Object.freeze({
      kind, from: address(input.from), to, cc, bcc,
      subject: cleanString(input.subject, 998), body: cleanString(input.body, 65_536, true),
      ...(reply ? { replySource: input.replySource } : {}),
    })
  }
  if (!['flag', 'move', 'label'].includes(kind)) invalid()
  exact(input, ['kind', 'handles', 'value'])
  const handles = list(input.handles, handle => {
    if (!/^[!-~]+$/.test(cleanString(handle, 512))) invalid()
    return handle
  })
  if (!handles.length || new Set(handles).size !== handles.length) invalid()
  const value = cleanString(input.value, 255)
  if (kind === 'flag') {
    if (!['read', 'unread'].includes(value)) invalid()
  } else {
    // Exact, visible names only. No IMAP patterns, path traversal, comma
    // expansion or implicit destructive destinations.
    if (value.normalize('NFC') !== value || !value.split('/').every(part =>
      /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._()&-]*$/u.test(part) &&
      !/[. ]$/.test(part) && !/^(trash|spam|junk|deleted items)$/i.test(part))) invalid()
  }
  return Object.freeze({ kind, handles, value })
}

// Per-recipient keys prevent a retry from evading a hold by changing a role,
// reordering addresses or dropping some recipients. Bind replies to their
// source even if the same correspondent receives identical text twice.
export function claimKeys(mail, salt) {
  if (!['send', 'draft'].includes(mail.kind)) return []
  const message = sha([salt, mail.kind, mail.from.toLowerCase(), mail.replySource ?? null,
    mail.subject.normalize('NFC'), mail.body.replaceAll('\r\n', '\n').normalize('NFC')])
  return [...mail.to, ...mail.cc, ...mail.bcc].map(address => sha([message, address.toLowerCase()]))
}

const safeFailures = ['refused', 'stale', 'capacity', 'busy']
const outcomes = ['accepted', 'held', 'unknown', 'partial', ...safeFailures]

// This is an internal, simulated adapter contract. The token binds a response
// to an exact owner decision. A missing or contradictory receipt never counts
// as proof of acceptance or refusal. Do not propagate arbitrary callback data.
export function validateReceipt(token, value) {
  const fail = () => invalid('INVALID_RECEIPT')
  if (!value || typeof value !== 'object') fail()
  const keys = ['kind', 'digest', 'status', 'ok', 'simulated']
  for (const k of ['ordinal', 'changed', 'undoToken']) if (Object.hasOwn(value, k)) keys.push(k)
  exact(value, keys, 'INVALID_RECEIPT')
  const { kind, digest, status, ok, simulated } = value
  if (kind !== token.kind || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) ||
      digest !== token.digest || !outcomes.includes(status) || simulated !== true ||
      ok !== (status === 'accepted')) fail()
  const result = { kind, digest, status, ok, simulated }
  if (!ok) {
    if (keys.length !== 5) fail()
  } else if (kind === 'send' || kind === 'draft') {
    if (keys.includes('changed') || keys.includes('undoToken')) fail()
    if (keys.includes('ordinal')) {
      if (!Number.isSafeInteger(value.ordinal) || value.ordinal < 1) fail()
      result.ordinal = value.ordinal
    }
  } else {
    if (keys.includes('ordinal') || !keys.includes('changed') ||
        !Number.isSafeInteger(value.changed) || value.changed < 0 || value.changed > token.targets) fail()
    result.changed = value.changed
    if (keys.includes('undoToken')) {
      if (!value.changed || typeof value.undoToken !== 'string' || !/^[0-9a-f]{48}$/.test(value.undoToken)) fail()
      result.undoToken = value.undoToken
    }
  }
  return Object.freeze(result)
}

export function receiptFor(token, status, details = {}) {
  if (!details || typeof details !== 'object' ||
      Reflect.ownKeys(details).some(k => !['ordinal', 'changed', 'undoToken', 'simulated'].includes(k)) ||
      (Object.hasOwn(details, 'simulated') && details.simulated !== true)) invalid('INVALID_RECEIPT')
  return validateReceipt(token, { ...details, kind: token.kind, digest: token.digest,
    status, ok: status === 'accepted', simulated: true })
}

export function createReviewQueue({ now = Date.now, monotonic = () => performance.now() } = {}) {
  const pending = new Map()
  // Never retain message contents for completed work. Failed/ambiguous mail
  // holds only recipient fingerprints for the lifetime of this simulation.
  const sendHolds = new Set()
  let last = 0, tick = 0
  function clock() {
    const time = now()
    const elapsed = monotonic()
    if (!Number.isSafeInteger(time) || time < last || time > Number.MAX_SAFE_INTEGER - TTL_MS ||
        !Number.isFinite(elapsed) || elapsed < tick || elapsed > Number.MAX_SAFE_INTEGER - TTL_MS) {
      pending.clear()
      invalid('INVALID_CLOCK')
    }
    last = time
    tick = elapsed
    for (const [id, entry] of pending) {
      if (time >= entry.view.expiresAt || tick >= entry.deadline) pending.delete(id)
    }
    return time
  }

  function propose(raw, context = '') {
    if (typeof context !== 'string') invalid()
    const action = snapshot(raw)
    const createdAt = clock()
    if (pending.size >= MAX_PENDING) invalid('QUEUE_FULL')
    const keys = claimKeys(action, 'session')
    if (keys.some(k => sendHolds.has(k))) invalid('SEND_HELD')
    const id = randomUUID()
    const tool = Object.freeze({ id, kind: action.kind, status: 'pending', expiresAt: createdAt + TTL_MS })
    const digest = sha(['simulated-review/v3', id, createdAt, tool.expiresAt, context, action])
    const view = Object.freeze({ ...tool, createdAt, digest, action })
    pending.set(id, { view, keys, deadline: tick + TTL_MS, reviewed: false })
    return tool
  }

  function review(id) {
    clock()
    const entry = pending.get(id)
    if (!entry) invalid('REVIEW_UNAVAILABLE')
    entry.reviewed = true
    return entry.view
  }

  async function decide(id, decision, apply) {
    exact(decision, ['decision', 'digest'], 'INVALID_DECISION')
    const choice = decision.decision
    const digest = decision.digest
    const decidedAt = clock()
    const entry = pending.get(id)
    if (!entry) invalid('REVIEW_UNAVAILABLE')
    const { view, reviewed } = entry
    if (!reviewed || digest !== view.digest || !['approve', 'reject'].includes(choice) ||
        (choice === 'approve' && typeof apply !== 'function')) invalid('INVALID_DECISION')

    // Consume before any callback or await. Rejecting a proposal also burns it.
    pending.delete(id)
    const finish = (status, result = null) => Object.freeze({
      tool: Object.freeze({ id, kind: view.kind, status }),
      human: Object.freeze({ ...view, status, decidedAt, result }),
    })
    if (choice === 'reject') return finish('rejected')
    const { keys, deadline } = entry
    if (keys.some(k => sendHolds.has(k))) invalid('SEND_HELD')
    let open = true
    const token = Object.freeze({
      kind: view.kind, digest: view.digest, actionHash: sha(view.action),
      targets: view.action.handles?.length ?? 0,
      active: () => open && clock() < view.expiresAt && tick < deadline,
    })
    if (keys.length + sendHolds.size > MAX_SEND_HOLDS) return finish('capacity')
    for (const k of keys) sendHolds.add(k)
    try {
      const result = validateReceipt(token, await apply(view.action, token))
      if (!result.ok && !safeFailures.includes(result.status)) return finish('uncertain', result)
      for (const k of keys) sendHolds.delete(k)
      return finish(result.ok ? 'applied' : result.status, result)
    } catch {
      // Lost acknowledgements are ambiguous. Never retry or surface raw errors.
      return finish('uncertain')
    } finally {
      open = false
    }
  }

  // Invalidate unexecuted proposals without erasing any in-flight or uncertain holds.
  return Object.freeze({ propose, review, decide, clearPending: () => pending.clear() })
}
