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

function snapshot(input) {
  const kind = input && Object.getOwnPropertyDescriptor(input, 'kind')?.value
  if (kind === 'draft' || kind === 'send') {
    exact(input, ['kind', 'from', 'to', 'cc', 'bcc', 'subject', 'body'])
    const to = list(input.to, address)
    const cc = list(input.cc, address)
    const bcc = list(input.bcc, address)
    const recipients = [...to, ...cc, ...bcc]
    if (!to.length || recipients.length > 50 ||
        new Set(recipients.map(s => s.toLowerCase())).size !== recipients.length) invalid()
    return Object.freeze({
      kind, from: address(input.from), to, cc, bcc,
      subject: cleanString(input.subject, 998), body: cleanString(input.body, 65_536, true),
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

function freezeResult(value, seen = new WeakSet()) {
  if (value && typeof value === 'object' && !seen.has(value)) {
    seen.add(value)
    for (const child of Object.values(value)) freezeResult(child, seen)
    Object.freeze(value)
  }
  return value
}

export function createReviewQueue({ now = Date.now } = {}) {
  const pending = new Map()
  // Never retain message contents for completed work. A failed/ambiguous
  // send holds only its fingerprint for the lifetime of this simulation.
  const sendHolds = new Set()
  let last = 0
  function clock() {
    const time = now()
    if (!Number.isSafeInteger(time) || time < last || time > Number.MAX_SAFE_INTEGER - TTL_MS) {
      invalid('INVALID_CLOCK')
    }
    last = time
    for (const [id, entry] of pending) {
      if (time >= entry.view.expiresAt) pending.delete(id)
    }
    return time
  }

  function propose(raw, context = '') {
    if (typeof context !== 'string') invalid()
    const action = snapshot(raw)
    const createdAt = clock()
    if (pending.size >= MAX_PENDING) invalid('QUEUE_FULL')
    if (action.kind === 'send' && sendHolds.has(sha(action))) invalid('SEND_HELD')
    const id = randomUUID()
    const tool = Object.freeze({ id, kind: action.kind, status: 'pending', expiresAt: createdAt + TTL_MS })
    const digest = sha(['simulated-review/v2', id, createdAt, tool.expiresAt, context, action])
    const view = Object.freeze({ ...tool, createdAt, digest, action })
    pending.set(id, { view, reviewed: false })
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
    const hold = view.kind === 'send' ? sha(view.action) : null
    if (hold) {
      if (sendHolds.has(hold) || sendHolds.size >= MAX_SEND_HOLDS) invalid('SEND_HELD')
      sendHolds.add(hold)
    }
    try {
      const result = freezeResult(structuredClone((await apply(view.action)) ?? null))
      if (result?.status === 'uncertain' || result?.ok === false) return finish('uncertain', result)
      if (hold) sendHolds.delete(hold)
      return finish('applied', result)
    } catch {
      // Lost acknowledgements are ambiguous. Never retry or surface raw errors.
      return finish('uncertain')
    }
  }

  return Object.freeze({ propose, review, decide })
}
