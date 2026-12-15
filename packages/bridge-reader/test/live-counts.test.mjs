import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createLiveSession, readCounts } from '../scripts/live-counts.mjs'
import { serve } from '../src/protocol.mjs'

const script = new URL('../scripts/live-counts.mjs', import.meta.url)
const tool = 'proton_inbox_counts'
const denied = { message:'Inbox counts unavailable' }
const init = [
  { id:1, method:'initialize', params:{ protocolVersion:'2025-11-25', capabilities:{},
    clientInfo:{ name:'synthetic', version:'1' } } },
  { method:'notifications/initialized' },
  { id:2, method:'tools/list' },
]
const call = (id, args = {}, name = tool) => ({ id, method:'tools/call', params:{ name, arguments:args } })
const frames = requests => requests.map(r => JSON.stringify({jsonrpc:'2.0', ...r}) + '\n').join('')
const counts = stamp => ({ source:'Proton Mail Bridge', scope:'INBOX', readOnly:true,
  asOf:new Date(stamp).toISOString(), total:6, unread:4, upstreamSync:'unknown' })

async function gateway(t, respond) {
  const token = randomBytes(32).toString('hex')
  const peers = new Set()
  const seen = []
  const listener = net.createServer(socket => {
    peers.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => peers.delete(socket))
    let request = ''
    socket.on('data', chunk => {
      request += chunk.toString('latin1')
      if (!request.includes('\n')) return
      const accepted = request === 'COUNTS ' + token + '\n'
      seen.push(accepted)
      if (accepted) respond(socket)
      else socket.destroy()
    })
  })
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  t.after(() => {
    for (const socket of peers) socket.destroy()
    listener.close()
  })
  return { seen, descriptor:{ token, port:listener.address().port, expiresAt:Date.now()+60_000 } }
}

test('the real executable discovers one empty-schema tool without opening any session', () => {
  const run = args => spawnSync(process.execPath, [fileURLToPath(script), ...args], {
    input:frames(init), encoding:'utf8', timeout:8000, windowsHide:true,
    env:{ SystemRoot:process.env.SystemRoot },
  })
  const discovery = run([])
  assert.equal(discovery.status, 0)
  assert.equal(discovery.stderr, '')
  const [info, list] = discovery.stdout.trim().split('\n').map(s => JSON.parse(s).result)
  assert.equal(info.serverInfo.name, 'bridge-reader')
  assert.deepEqual(list.tools.map(t => t.name), [tool])
  assert.deepEqual(list.tools[0].inputSchema, { type:'object', properties:{}, additionalProperties:false })
  const invalid = run(['--profile'])
  assert.equal(invalid.status, 2)
  assert.equal(invalid.stdout + invalid.stderr, '')
})

test('MCP discloses only validated aggregates. Invalid calls do not load a session', async t => {
  const stamp = Date.now()
  const { descriptor, seen } = await gateway(t, socket => {
    socket.write('COUNTS 6 ')
    socket.end('4 ' + stamp + '\n')
  })
  let loads = 0
  const session = createLiveSession(() => {
    if (++loads === 1) return descriptor
    throw new Error('PRIVATE_DETAIL_CANARY')
  })
  const requests = [...init, call(3,{ mailbox:'OTHER_CANARY' }), call(4,{},'mail_status'), call(5), call(6)]
  let wire = ''
  const output = new Writable({ write(chunk, _codec, done) { wire += chunk; done() } })
  await serve({session, input:Readable.from([frames(requests)]), output})
  assert.equal(loads, 2)
  assert.deepEqual(seen, [true])
  assert.ok(!wire.includes(descriptor.token))
  assert.doesNotMatch(wire, /CANARY|session\.v1|127\.0\.0\.1/)
  const replies = wire.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(replies[2].result.isError, true)
  assert.equal(replies[3].error.code, -32602)
  assert.deepEqual(replies[4].result.structuredContent, counts(stamp))
  assert.deepEqual(JSON.parse(replies[4].result.content[0].text), counts(stamp))
  assert.equal(replies[5].result.isError, true)
  assert.match(replies[5].result.content[0].text, /Inbox counts unavailable.*Do not report zero, retry/)
  assert.equal(replies[5].result.structuredContent, undefined)
})

test('untrusted descriptors cannot steer the connection or inject commands', async t => {
  const { descriptor, seen } = await gateway(t, s => s.end())
  for (const patch of [
    { host:'localhost' }, { port:1023 }, { port:65536 }, { port:String(descriptor.port) },
    { token:descriptor.token+'\n' }, { token:'G'.repeat(64) }, { token:[] },
    { expiresAt:Date.now() }, { expiresAt:String(descriptor.expiresAt) }, { expiresAt:Date.now()+1_900_000 },
  ]) await assert.rejects(readCounts({...descriptor,...patch}), denied)
  let accessed = false
  const getter = Object.defineProperty({...descriptor}, 'token', { get() { accessed = true } })
  for (const bad of [null, [], Object.create(descriptor), getter]) await assert.rejects(readCounts(bad), denied)
  assert.equal(accessed, false)
  assert.deepEqual(seen, [])
})

test('EOF, byte limit, exact numeric fields and freshness are mandatory', async t => {
  const stamp = Date.now()
  const replies = [
    '', 'STOP PRIVATE_CANARY\n', 'X'.repeat(65), 'COUNTS 01 1 '+stamp+'\n',
    'COUNTS 1 2 '+stamp+'\n', 'COUNTS 4294967296 0 '+stamp+'\n', 'COUNTS 6 4 '+stamp,
    'COUNTS 6 4 '+stamp+'\r\n', 'COUNTS 6 4 '+stamp+'\nEXTRA', 'COUNTS 6 4 '+stamp+'\n\n',
    'COUNTS 6 4 '+(stamp-45_000)+'\n', 'COUNTS 6 4 '+(stamp+15_000)+'\n',
  ]
  const { descriptor } = await gateway(t, s => s.end(replies.shift()))
  for (const _ of [...replies]) await assert.rejects(readCounts(descriptor), denied)
  assert.equal(replies.length, 0)
})

test('a stalled response cannot outlive the authorization even after a complete line', async t => {
  const { descriptor } = await gateway(t, s => s.write('COUNTS 1 1 '+Date.now()+'\n'))
  const start = Date.now()
  await assert.rejects(readCounts({...descriptor, expiresAt:start+200}), denied)
  assert.ok(Date.now()-start < 5000)
})

test('the default loader is fresh and bounded inside a disposable profile only', async t => {
  const root = mkdtempSync(join(tmpdir(), 'reader-counts-'))
  const base = join(root,'AppData','Local','ProtonReader')
  const path = join(base,'session.v1')
  mkdirSync(base, {recursive:true})
  t.after(() => {
    try { unlinkSync(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
    for (const dir of [base,join(root,'AppData','Local'),join(root,'AppData'),root]) rmdirSync(dir)
  })
  const { descriptor, seen } = await gateway(t, s => s.end('COUNTS 0 0 '+Date.now()+'\n'))
  writeFileSync(path, JSON.stringify(descriptor))
  // Check isolation before constructing the session. Never consult the
  // caller's home or pass the test capability via process arguments.
  const code = [
    'import {homedir} from "node:os"',
    'import {readFileSync,writeFileSync,unlinkSync} from "node:fs"',
    'import assert from "node:assert/strict"',
    'import {createLiveSession} from '+JSON.stringify(script.href),
    'if (homedir() !== process.cwd()) process.exit(3)',
    'const session = createLiveSession()',
    'const run = () => session.call("proton_inbox_counts", {})',
    'const p = "AppData/Local/ProtonReader/session.v1"',
    'const original = readFileSync(p,"utf8")',
    'const result = await run()',
    'assert.equal(result.total,0); assert.equal(result.unread,0)',
    'for (const bad of ["{", " ".repeat(1024)+original, "{\\"port\\":1024,"+original.slice(1)]) {',
    '  writeFileSync(p,bad); await assert.rejects(run(),{message:"Inbox counts unavailable"})',
    '}',
    'unlinkSync(p); await assert.rejects(run(),{message:"Inbox counts unavailable"})',
  ].join('\n')
  const child = spawn(process.execPath, ['--input-type=module','-e',code], {
    cwd:root, env:{ SystemRoot:process.env.SystemRoot, HOME:root, USERPROFILE:root },
    timeout:15_000, windowsHide:true, stdio:'ignore',
  })
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
  assert.deepEqual(seen, [true])
})
