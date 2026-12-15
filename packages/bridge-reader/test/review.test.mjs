import assert from 'node:assert/strict'
import test from 'node:test'
import { createReviewQueue } from '../src/review.mjs'

const message = (changes = {}) => ({
  kind: 'send', from: 'me@example.org', to: ['mail+test@example.org'],
  cc: ['colleague@example.net'], bcc: ['hidden@example.org'],
  subject: 'Revisión', body: 'Line one.\r\nLine two.\n', ...changes,
})
const edit = (changes = {}) => ({ kind: 'move', handles: ['h-1', 'h-2'], value: 'Folders/Revisión', ...changes })
const approve = ({ digest }) => ({ decision: 'approve', digest })
const unavailable = { code: 'REVIEW_UNAVAILABLE' }

test('human sees exact immutable action, tools see status only', async () => {
  const queue = createReviewQueue({ now: () => 10 })
  const input = message()
  const proposal = queue.propose(input)
  input.to[0] = 'changed@example.org'
  input.body = 'different'
  const view = queue.review(proposal.id)
  assert.deepEqual(proposal, { id: view.id, kind: 'send', status: 'pending', expiresAt: 300010 })
  assert.deepEqual(view.action, message())
  assert.match(view.digest, /^[a-f0-9]{64}$/)
  assert.throws(() => { view.action.bcc.length = 0 }, TypeError)
  assert.throws(() => { view.action.subject = 'changed' }, TypeError)
  assert.throws(() => { view.digest = '' }, TypeError)
  let received
  const result = { accepted: ['mail+test@example.org'], receipt: 'fixture' }
  const out = await queue.decide(view.id, approve(view), action => {
    received = action
    return result
  })
  assert.equal(received, view.action)
  assert.deepEqual(out.tool, { id: view.id, kind: 'send', status: 'applied' })
  assert.deepEqual(out.human, { ...view, status: 'applied', decidedAt: 10, result })
  result.accepted.length = 0
  assert.deepEqual(out.human.result.accepted, ['mail+test@example.org'])
  assert.throws(() => out.human.result.accepted.pop(), TypeError)
  assert.throws(() => queue.review(view.id), unavailable)
})

test('draft, label, move and both flags bind to their specific actions', async () => {
  const queue = createReviewQueue()
  for (const input of [
    message({ kind: 'draft', cc: [], bcc: [] }), edit(),
    edit({ kind: 'label', value: 'Labels/Research 2026' }),
    edit({ kind: 'flag', value: 'read' }), edit({ kind: 'flag', value: 'unread' }),
  ]) {
    const copy = structuredClone(input)
    const view = queue.review(queue.propose(input).id)
    if (input.handles) input.handles.reverse()
    let seen
    const out = await queue.decide(view.id, approve(view), action => { seen = action })
    assert.deepEqual(seen, copy)
    assert.equal(out.tool.status, 'applied')
    assert.ok(Object.isFrozen(seen.handles ?? seen.to))
  }
})

test('rejects direct decisions, cross-request approval, changed action and repeated decisions', async () => {
  const queue = createReviewQueue({ now: () => 1 })
  const a = queue.propose(message())
  const b = queue.propose(message())
  let calls = 0
  const apply = () => { calls++ }
  const bad = { code: 'INVALID_DECISION' }
  await assert.rejects(queue.decide(a.id, approve(a), apply), bad)
  const first = queue.review(a.id)
  const second = queue.review(b.id)
  assert.notEqual(first.digest, second.digest)
  for (const choice of [true, 'approve', approve(second), { ...approve(first), action: edit() },
    { ...approve(first), decision: 'yes' }, { ...approve(first), digest: 'other' }]) {
    await assert.rejects(queue.decide(a.id, choice, apply), bad)
  }
  await assert.rejects(queue.decide(a.id, approve(first)), bad)
  const out = await queue.decide(a.id, { decision: 'reject', digest: first.digest }, apply)
  assert.equal(out.tool.status, 'rejected')
  await assert.rejects(queue.decide(a.id, approve(first), apply), unavailable)
  assert.equal(calls, 0)
})

test('expiry is exclusive and the clock cannot go backwards', async () => {
  let now = 1
  const queue = createReviewQueue({ now: () => now })
  const view = queue.review(queue.propose(edit()).id)
  now = 0
  assert.throws(() => queue.review(view.id), { code: 'INVALID_CLOCK' })
  now = view.expiresAt
  await assert.rejects(queue.decide(view.id, approve(view), () => 1), unavailable)
  assert.throws(() => queue.review(view.id), unavailable)
})

test('single-use consumption precedes async callback; ambiguous sends are held', async () => {
  const queue = createReviewQueue()
  const x = queue.review(queue.propose(message()).id)
  const y = queue.review(queue.propose(message()).id)
  let calls = 0
  const apply = async () => {
    calls++
    await new Promise(resolve => setImmediate(resolve))
    throw new Error('untrusted private SMTP response')
  }
  const first = queue.decide(x.id, approve(x), apply)
  await assert.rejects(queue.decide(x.id, approve(x), apply), unavailable)
  await assert.rejects(queue.decide(y.id, approve(y), apply), { code: 'SEND_HELD' })
  const out = await first
  assert.equal(out.tool.status, 'uncertain')
  assert.equal(out.human.result, null)
  assert.doesNotMatch(JSON.stringify(out), /private SMTP/)
  assert.throws(() => queue.propose(message()), { code: 'SEND_HELD' })
  assert.equal(calls, 1)
})

test('explicit uncertainty is never presented as success', async () => {
  const q = createReviewQueue()
  const view = q.review(q.propose(message()).id)
  const result = await q.decide(view.id, approve(view), () => ({ status: 'uncertain', privateId: 123 }))
  assert.equal(result.tool.status, 'uncertain')
  assert.equal(result.human.result.privateId, 123)
  assert.equal(result.tool.privateId, undefined)
  assert.throws(() => q.propose(message()), { code: 'SEND_HELD' })
})

test('strict message and organization schemas reject invalid input without echoing it', () => {
  const queue = createReviewQueue()
  const bad = [
    null, 1, {}, [], message({ kind: 'delete' }), message({ confirmed: true }),
    message({ attachments: [] }), message({ headers: {} }), message({ body: 'bad\u001b[31m' }),
    message({ subject: 'injected\r\nBcc: mail@example.net' }), message({ subject: '\u202e' }),
    message({ from: 'Name <name@example.org>' }), message({ to: ['bad@-foo.org'] }),
    message({ to: ['a@example.com,other@example.org'] }), message({ to: 'a@b.net' }),
    message({ cc: ['evil@example.net\n'] }), message({ bcc: ['me@localhost'] }),
    message({ body: 'é'.repeat(32769) }), message({ to: Array(1) }), message({ to: [] }),
    message({ bcc: ['COLLEAGUE@example.net'] }), message({ cc: Array(51).fill('a@b.org') }),
    edit({ handles: [] }), edit({ handles: ['a', 'a'] }), edit({ handles: ['x\n'] }),
    edit({ handles: Array(51).fill('a') }), edit({ kind: 'flag', value: 'deleted' }),
    ...['', 'Trash', 'Folders/Spam', '../account', 'a,b', 'x//y', 'x*', 'x\r\n', 'a/.', 'x\u0000'].map(value => edit({ value })),
  ]
  let evaluated = false
  bad.push({ ...message(), get subject() { evaluated = true; return 'secret' } })
  for (const input of bad) assert.throws(() => queue.propose(input), { code: 'INVALID_ACTION', message: 'INVALID_ACTION' })
  assert.equal(evaluated, false)
})

test('pending work is bounded, expired slots are recovered lazily', () => {
  let time = 0
  const q = createReviewQueue({ now: () => time })
  for (let i = 0; i < 32; i++) q.propose(edit())
  assert.throws(() => q.propose(edit()), { code: 'QUEUE_FULL' })
  time = 300000
  assert.equal(q.propose(edit()).status, 'pending')
})
