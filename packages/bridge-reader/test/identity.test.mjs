import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const launcher = fileURLToPath(new URL('../src/stdio.mjs', import.meta.url))
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const request = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params })
const call = (id, name, args = {}) => request(id, 'tools/call', { name, arguments: args })
const input = [
  request(1, 'initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'identity-test', version: '1' },
  }),
  request(undefined, 'notifications/initialized'),
  request(2, 'tools/list'),
  call(3, 'mail_status'),
  call(4, 'mail_count'),
  call(5, 'mail_list', { subjectContains: 'agenda' }),
].map(message => JSON.stringify(message) + '\n').join('')

// Use the real executable from an unrelated, empty directory. Never inherit
// account settings from a developer machine, even when checking the defaults.
function run(t, args) {
  const cwd = mkdtempSync(join(tmpdir(), 'reader-identity-'))
  t.after(() => rmdirSync(cwd))
  const result = spawnSync(process.execPath, [launcher, ...args], {
    cwd, input, env: { SystemRoot: process.env.SystemRoot }, encoding: 'utf8',
    timeout: 10_000, maxBuffer: 128 * 1024, windowsHide: true,
  })
  assert.ifError(result.error)
  assert.deepEqual(readdirSync(cwd), [])
  return result
}

for (const args of [[], ['metadata']]) {
  test(`scoped reader launches from a clean directory with ${args[0] ?? 'default'} arguments`, t => {
    const { status, stdout, stderr } = run(t, args)
    assert.equal(status, 0)
    assert.equal(stderr, '')
    const replies = stdout.trimEnd().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(replies.map(r => r.id), [1, 2, 3, 4, 5])
    const [init, tools, ...results] = replies.map(r => r.result)
    assert.deepEqual(init.serverInfo, { name: 'bridge-reader', version })
    assert.deepEqual(tools.tools.map(tool => tool.name).sort(), ['mail_count', 'mail_list', 'mail_status'])
    const [info, count, page] = results.map(result => {
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
      return result.structuredContent
    })
    assert.equal(info.profile, 'metadata')
    assert.equal(info.simulated, true)
    assert.equal(info.scope, 'Review')
    assert.equal(info.bodyReadsRemaining, 0)
    assert.deepEqual([count.total, count.unread], [6, 4])
    assert.deepEqual(page.rows.map(row => row.subject), ['Agenda for Friday', 'Older imported agenda'])
    assert.ok(page.rows.every(row => !Object.hasOwn(row, 'text')))
  })
}

test('synthetic launcher rejects a live profile before initialization', t => {
  const { status, stdout } = run(t, ['live'])
  assert.equal(status, 2)
  assert.equal(stdout, '')
})
