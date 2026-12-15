import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, copyFile, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { reconcileDelivery, simulateDelivery } from '../src/delivery.mjs'
import { createReviewQueue } from '../src/review.mjs'
import { createSession } from '../src/session.mjs'
import { fixture, message } from '../src/mailbox.mjs'

const action = {
  kind: 'send', from: 'owner@example.com', to: ['a@example.com'],
  cc: ['b@example.com'], bcc: ['private@example.com'],
  subject: 'Sensitive fixture', body: 'Body canary\r\nSecond line',
}
const held = { status: 'held', ok: false }
async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'delivery-lab-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

// Run a separate Node process without putting the envelope in arguments.
function child(path, code) {
  const url = new URL('../src/delivery.mjs', import.meta.url).href
  const script = `
    import { simulateDelivery } from ${JSON.stringify(url)}
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    import { readFileSync } from 'node:fs'
    const { directory, action } = JSON.parse(readFileSync(0, 'utf8'))
    ${code}
  `
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    input: JSON.stringify({ directory: path, action }), encoding: 'utf8', timeout: 10000,
  })
}

test('an accepted send is held across process changes, without storing mail', async t => {
  const dir = await directory(t)
  assert.deepEqual(await simulateDelivery(dir, action), { status: 'accepted', ok: true })
  const other = child(dir, 'console.log(JSON.stringify(await simulateDelivery(directory, action)))')
  assert.equal(other.status, 0, other.stderr)
  assert.deepEqual(JSON.parse(other.stdout), held)
  assert.deepEqual((await readdir(dir)).sort(), ['claims', 'seal'])
  for (const name of await readdir(dir)) {
    const contents = await readFile(join(dir, name), 'utf8')
    assert.match(contents, /^[a-f0-9]{64}(?:\n[a-f0-9]{64})*$/)
    assert.doesNotMatch(contents, /@|sensitive|canary/i)
  }
})

test('partial handoff blocks all recipient subsets, overlaps and field changes', async t => {
  const dir = await directory(t)
  assert.deepEqual(await simulateDelivery(dir, action, 'partial'), { status: 'partial', ok: false })
  for (const address of [...action.to, ...action.cc, ...action.bcc]) {
    const next = { ...action, to: [address.toUpperCase()], cc: [], bcc: [], body: action.body.replace('\r\n', '\n') }
    assert.deepEqual(await simulateDelivery(dir, next), held)
  }
  const overlap = { ...action, to: ['new@example.com'], cc: action.to, bcc: [] }
  assert.deepEqual(await simulateDelivery(dir, overlap), held)
  assert.equal((await simulateDelivery(dir, { ...overlap, cc: [] })).status, 'accepted')
})

test('lost acknowledgment remains held after the original process exits', async t => {
  const dir = await directory(t)
  const other = child(dir, `
    const result = await simulateDelivery(directory, action, 'unknown')
    process.exit(result.status === 'unknown' ? 77 : 1)
  `)
  assert.equal(other.status, 77, other.stderr)
  assert.deepEqual(await simulateDelivery(dir, action), held)
  assert.deepEqual(await simulateDelivery(dir, { ...action, cc: [], bcc: [] }), held)
})

test('process death after claim never permits automatic lock recovery', async t => {
  const dir = await directory(t)
  const other = child(dir, `
    const rename = fs.rename
    fs.rename = async (from, to) => {
      await rename(from, to)
      if (to.endsWith('seal')) process.exit(83)
    }
    syncBuiltinESMExports()
    await simulateDelivery(directory, action)
  `)
  assert.equal(other.status, 83, other.stderr)
  assert.deepEqual((await readdir(dir)).sort(), ['claims', 'pending', 'seal'])
  assert.deepEqual(await simulateDelivery(dir, action), held)
})

test('concurrent overlapping claims can have only one winner', async t => {
  const dir = await directory(t)
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    simulateDelivery(dir, i % 2 ? action : { ...action, to: action.bcc, bcc: [], cc: [] })))
  assert.equal(results.filter(r => r.status === 'accepted').length, 1)
  assert.equal(results.filter(r => r.status === 'held').length, 11)
})

test('a definitive refusal releases its own claim only; drafts and sends are independent', async t => {
  const dir = await directory(t)
  const draft = { kind: 'draft', from: action.from, to: action.to, subject: action.subject, body: action.body }
  assert.equal((await simulateDelivery(dir, draft)).status, 'accepted')
  assert.equal((await simulateDelivery(dir, action, 'refused')).status, 'refused')
  assert.deepEqual(await simulateDelivery(dir, draft), held)
  assert.equal((await simulateDelivery(dir, action)).status, 'accepted')
  assert.deepEqual(await simulateDelivery(dir, action, 'refused'), held)
  assert.deepEqual(await simulateDelivery(dir, action), held)
})

test('damaged, incomplete, transplanted and foreign ledgers fail closed', async t => {
  const source = await directory(t)
  await simulateDelivery(source, action)
  const other = { ...action, subject: 'Different subject' }
  const copied = await directory(t)
  for (const file of ['claims', 'seal']) await copyFile(join(source, file), join(copied, file))
  assert.deepEqual(await simulateDelivery(copied, other), held)
  for (const tamper of [
    dir => writeFile(join(dir, 'claims'), '0'.repeat(64)),
    dir => writeFile(join(dir, 'seal'), '0'.repeat(64)),
    dir => unlink(join(dir, 'claims')),
    dir => unlink(join(dir, 'seal')),
    dir => writeFile(join(dir, 'foreign'), 'unrelated'),
  ]) {
    const dir = await directory(t)
    assert.equal((await simulateDelivery(dir, action)).status, 'accepted')
    await tamper(dir)
    assert.deepEqual(await simulateDelivery(dir, other), held)
  }
})

test('malformed inputs or unprotected folders are not initialized', async t => {
  const dir = await directory(t)
  for (const value of [null, { ...action, headers: {} }, { ...action, to: [] }, { ...action, kind: 'label' }]) {
    assert.deepEqual(await simulateDelivery(dir, value), held)
  }
  assert.deepEqual(await simulateDelivery(dir, action, 'unsupported'), held)
  assert.deepEqual(await simulateDelivery(join(dir, 'missing'), action), held)
  if (process.platform !== 'win32') {
    await chmod(dir, 0o755)
    assert.deepEqual(await simulateDelivery(dir, action), held)
  }
  assert.deepEqual(await readdir(dir), [])
})

function reviewed(dir, queue, input, outcome = 'accepted') {
  const view = queue.review(queue.propose(input).id)
  return queue.decide(view.id, { digest: view.digest, decision: 'approve' },
    (mail, token) => simulateDelivery(dir, mail, outcome, token))
}

test('disjoint simultaneous owner decisions all reach the simulator once', async t => {
  const dir = await directory(t)
  const jobs = Array.from({ length: 8 }, (_, i) => ({ ...action,
    to: ['guest' + i + '@example.org'], cc: [], bcc: [], body: 'request ' + i }))
  const results = await Promise.all(jobs.map(job => reviewed(dir, createReviewQueue(), job)))
  assert.ok(results.every(result => result.tool.status === 'applied'))
  for (const job of jobs) assert.deepEqual(await simulateDelivery(dir, job), held)
})

test('distinct conversations allow identical replies, retries of the same conversation stay held', async t => {
  const dir = await directory(t)
  const queue = createReviewQueue()
  const a = { ...action, replySource: 'a'.repeat(64) }
  const b = { ...action, replySource: 'b'.repeat(64) }
  assert.equal((await reviewed(dir, queue, a, 'unknown')).tool.status, 'uncertain')
  assert.equal((await reviewed(dir, queue, b)).tool.status, 'applied')
  for (const repeat of [a, b, { ...b, to: action.bcc, cc: [], bcc: [] }]) {
    const result = await reviewed(dir, createReviewQueue(), repeat)
    assert.equal(result.tool.status, 'uncertain')
    assert.equal(result.human.result.status, 'held')
  }
})

test('refusal is explicit and allows a freshly reviewed request on the same queue', async t => {
  const dir = await directory(t)
  const queue = createReviewQueue()
  const view = queue.review(queue.propose(action).id)
  let repeated
  const result = await queue.decide(view.id, { digest: view.digest, decision: 'approve' }, async (mail, token) => {
    const refusal = await simulateDelivery(dir, mail, 'refused', token)
    repeated = await simulateDelivery(dir, mail, 'accepted', token)
    return refusal
  })
  assert.equal(result.tool.status, 'refused')
  assert.equal(repeated.status, 'held')
  assert.equal((await reviewed(dir, queue, action)).tool.status, 'applied')
})

test('a token cannot certify a different send and an expired queued decision cannot dispatch', async t => {
  const dir = await directory(t)
  let tick = 0
  const q = createReviewQueue({ monotonic: () => tick })
  const submit = fn => {
    const view = q.review(q.propose(action).id)
    return q.decide(view.id, { digest: view.digest, decision: 'approve' }, fn)
  }
  const delayed = submit((mail, token) => {
    tick += 300000
    return simulateDelivery(dir, mail, 'accepted', token)
  })
  assert.equal((await delayed).tool.status, 'stale')
  const changed = await submit((mail, token) =>
    simulateDelivery(dir, { ...mail, body: 'altered' }, 'accepted', token))
  assert.equal(changed.tool.status, 'uncertain')
  assert.deepEqual(await readdir(dir), [])
})

test('owner reconciliation requires the exact unknown batch and rejects old challenges', async t => {
  const dir = await directory(t)
  const unknown = await simulateDelivery(dir, action, 'unknown')
  assert.equal(unknown.status, 'unknown')
  const inspection = await reconcileDelivery(dir, action)
  assert.equal(inspection.status, 'unknown')
  const decision = { choice: 'verified-refusal', challenge: inspection.challenge }
  const subset = { ...action, cc: [], bcc: [] }
  assert.equal((await reconcileDelivery(dir, subset, decision)).status, 'held')
  assert.equal((await reconcileDelivery(dir, { ...action, cc: action.bcc, bcc: action.cc }, decision)).status, 'held')
  assert.deepEqual(await simulateDelivery(dir, subset), held)
  assert.equal((await reconcileDelivery(dir, action, decision)).status, 'released')
  assert.equal((await simulateDelivery(dir, action, 'unknown')).status, 'unknown')
  assert.equal((await reconcileDelivery(dir, action, decision)).status, 'held')
  const next = await reconcileDelivery(dir, action)
  assert.notEqual(next.challenge, inspection.challenge)
  const resolution = { choice: 'verified-acceptance', challenge: next.challenge }
  assert.equal((await reconcileDelivery(dir, action, resolution)).status, 'confirmed')
  assert.equal((await reconcileDelivery(dir, action, { ...resolution, choice: 'verified-refusal' })).status, 'held')
  assert.deepEqual(await simulateDelivery(dir, action), held)
  const partial = { ...action, body: 'Partial' }
  await simulateDelivery(dir, partial, 'partial')
  assert.equal((await reconcileDelivery(dir, partial)).status, 'held')
  assert.deepEqual(await simulateDelivery(dir, partial), held)
})

test('capacity is a preflight result, smaller disjoint requests can still fit', async t => {
  const dir = await directory(t)
  const queue = createReviewQueue()
  const recipients = Array.from({ length: 50 }, (_, i) => 'member' + i + '@example.com')
  const batch = { ...action, to: recipients, cc: [], bcc: [] }
  for (let i = 0; i < 81; i++) {
    const result = await reviewed(dir, queue, { ...batch, body: 'group ' + i })
    assert.equal(result.tool.status, 'applied')
  }
  for (let i = 0; i < 2; i++) {
    const result = await reviewed(dir, queue, batch)
    assert.equal(result.tool.status, 'capacity')
    assert.equal(result.human.result.status, 'capacity')
  }
  assert.equal((await reviewed(dir, queue, action)).tool.status, 'applied')
})

function proposal(session, args) {
  const { id } = session.call('mail_propose_message', args)
  const view = session.review(id)
  return { view, approve: claim => session.decide(id, { decision: 'approve', digest: view.digest }, claim) }
}
const response = { kind: 'send', to: ['contact@example.com'], cc: [], bcc: [], subject: 'Re: Meeting', body: 'OK' }
const viaLedger = (dir, outcome) => (mail, token) => simulateDelivery(dir, mail, outcome, token)

test('new reply handles preserve source identity after session restart', async t => {
  const dir = await directory(t)
  const box = fixture([message(1, { subject: 'Meeting' }), message(2, { subject: 'Meeting' })])
  const launch = () => {
    const session = createSession({ profile: 'lab', box })
    t.after(() => session.close())
    return session.call('mail_list').rows.map(({ handle }) =>
      proposal(session, { ...response, replyToHandle: handle }))
  }
  const [first, second] = launch()
  assert.notEqual(first.view.action.replySource, second.view.action.replySource)
  const results = await Promise.all([first.approve(viaLedger(dir)), second.approve(viaLedger(dir))])
  assert.deepEqual(results.map(r => r.tool.status), ['applied', 'applied'])
  const [repeat] = launch()
  assert.notEqual(repeat.view.replyToHandle, first.view.replyToHandle)
  assert.equal(repeat.view.action.replySource, first.view.action.replySource)
  assert.equal((await repeat.approve(viaLedger(dir))).human.result.status, 'held')
  assert.equal(box.outbox.length, 2)
})

test('stale reply revalidation stops before handoff and does not poison a new proposal', async t => {
  const dir = await directory(t)
  const box = fixture([message(1)])
  const session = createSession({ profile: 'lab', box })
  t.after(() => session.close())
  const msg = { ...response, replyToHandle: session.call('mail_list').rows[0].handle }
  const a = proposal(session, msg)
  box.rows[0].unread = false
  let calls = 0
  assert.equal((await a.approve(() => { calls++ })).tool.status, 'stale')
  assert.equal(calls, 0)
  await assert.rejects(a.approve(viaLedger(dir)), { code: 'REVIEW_UNAVAILABLE' })
  assert.equal((await proposal(session, msg).approve(viaLedger(dir, 'refused'))).tool.status, 'refused')
  assert.equal((await proposal(session, msg).approve(viaLedger(dir))).tool.status, 'applied')
  assert.equal(box.outbox.length, 1)
})

test('contradictory, missing and foreign claims never enter either simulated sink', async t => {
  for (const kind of ['send', 'draft']) {
    for (const callback of [
      () => undefined, () => ({ status: 'accepted', ok: false }),
      (_, token) => ({ ...token, status: 'accepted', ok: true, private: 'hidden' }),
      (_, token) => ({ digest: 'a'.repeat(64), kind: token.kind, status: 'accepted', ok: true, simulated: true }),
    ]) {
      const box = fixture()
      const session = createSession({ profile: 'lab', box })
      t.after(() => session.close())
      const msg = { ...response, kind }
      const result = await proposal(session, msg).approve(callback)
      assert.equal(result.tool.status, 'uncertain')
      assert.equal(result.human.result, null)
      assert.equal(box.outbox.length + box.drafts.length, 0)
      assert.throws(() => proposal(session, msg), { code: 'SEND_HELD' })
    }
  }
})
