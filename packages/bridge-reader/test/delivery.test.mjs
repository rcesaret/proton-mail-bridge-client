import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, copyFile, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { simulateDelivery } from '../src/delivery.mjs'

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
