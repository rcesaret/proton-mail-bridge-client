// Disposable in-memory TLS servers. No real session, profile or Bridge access.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import tls from 'node:tls'
import { createMailRequest, request } from '../scripts/mail-transport.mjs'

const unavailable = { message:'Mail unavailable' }
const encode = value => Buffer.from(JSON.stringify(value), 'utf8').toString('base64')
const result = value => 'RESULT ' + encode(value) + '\n'

function identity() {
  const native = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'mingw64', 'bin', 'openssl.exe')
  const openssl = process.platform === 'win32' && existsSync(native) ? native : 'openssl'
  const pem = execFileSync(openssl, [
    'req', '-config', '-', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-nodes', '-keyout', '-', '-days', '1', '-subj', '/CN=synthetic-owner.invalid',
  ], { input:'[req]\ndistinguished_name=dn\n[dn]\n', encoding:'utf8', stdio:['pipe','pipe','ignore'] })
  const split = pem.indexOf('-----BEGIN CERTIFICATE-----')
  assert(split > 0)
  const cert = pem.slice(split)
  const pin = new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase()
  return { key:pem.slice(0, split), cert, pin }
}

async function fixture(t, respond) {
  const { key, cert, pin } = identity()
  const sockets = new Set()
  const closed = []
  const seen = []
  const server = tls.createServer({ key, cert, minVersion:'TLSv1.2' }, socket => {
    socket.on('error', () => {})
    let data = ''
    socket.on('data', chunk => {
      data += chunk.toString('latin1')
      if (data.includes('\n')) {
        seen.push(data)
        respond(socket)
        data = ''
      }
    })
    socket.on('close', () => { if (data) seen.push(data) })
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    closed.push(new Promise(resolve => socket.once('close', () => {
      sockets.delete(socket)
      resolve()
    })))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  const descriptor = { port:server.address().port, token:randomBytes(32).toString('hex'), pin }
  return { seen, closed, descriptor, load:() => JSON.stringify(descriptor) }
}

test('one fresh pinned connection per call, exact wire format and UTF-8 round trip', async t => {
  assert.equal(typeof request, 'function')
  const args = { text:'México\n✓' }
  const reply = { status:'ok', messages:[{ text:'¿Mañana?' }] }
  const first = await fixture(t, socket => {
    socket.write('RES')
    socket.end(result(reply).slice(3))
  })
  const second = await fixture(t, socket => socket.end(result({ total:0 })))
  const queue = [first, second]
  const call = createMailRequest(() => queue.shift().load())
  assert.deepEqual(await call('proton_search', args), reply)
  assert.deepEqual(await call('proton_inbox_counts', {}), { total:0 })
  assert.deepEqual(first.seen, ['MAIL ' + first.descriptor.token + ' ' +
    encode({ name:'proton_search', args }) + '\n'])
  assert.deepEqual(second.seen, ['MAIL ' + second.descriptor.token + ' ' +
    encode({ name:'proton_inbox_counts', args:{} }) + '\n'])
  await assert.rejects(call('proton_send', {}), unavailable)
})

test('an independently generated mismatched leaf receives zero application bytes', async t => {
  const server = await fixture(t, socket => socket.end(result({ status:'ok' })))
  const call = createMailRequest(() => JSON.stringify({ ...server.descriptor, pin:identity().pin }))
  await assert.rejects(call('proton_send', { body:'PRIVATE_CANARY' }), unavailable)
  await Promise.all(server.closed)
  assert.equal(server.closed.length, 1)
  assert.deepEqual(server.seen, [])
})

test('invalid descriptors and oversize requests fail privately before opening a socket', async t => {
  const server = await fixture(t, socket => socket.end())
  const d = server.descriptor
  const raw = server.load()
  const bad = [null, [], { ...d, host:'127.0.0.1' }, { ...d, port:String(d.port) },
    { ...d, port:65536 }, { ...d, port:1023 }, { ...d, pin:'A'.repeat(64) },
    { ...d, pin:null }, { ...d, token:'x'.repeat(64) }, { ...d, token:[d.token] },
    { ...d, token:d.token + '\n' }].map(x => JSON.stringify(x))
  bad.push('', 'PRIVATE_CANARY', raw + ' '.repeat(1024), '{"port":10000,' + raw.slice(1),
    raw + '\u00a0', raw.replace('"pin"', '"p\\u0069n"'))
  for (const text of bad) await assert.rejects(createMailRequest(() => text)('proton_send', {}), unavailable)
  const failure = createMailRequest(() => { throw new Error('PRIVATE_CANARY') })
  await assert.rejects(failure('proton_send', {}), unavailable)
  await assert.rejects(createMailRequest(server.load)('proton_send', { body:'x'.repeat(73729) }), unavailable)
  assert.equal(server.closed.length, 0)
})

test('request and response caps include their exact maximum canonical base64 lengths', async t => {
  const name = 'proton_search'
  const args = { text:'x'.repeat(73728 - JSON.stringify({ name, args:{ text:'' } }).length) }
  const reply = { text:'y'.repeat(786432 - JSON.stringify({ text:'' }).length) }
  assert.equal(encode({ name, args }).length, 98304)
  assert.equal(encode(reply).length, 1048576)
  const server = await fixture(t, socket => socket.end(result(reply)))
  const call = createMailRequest(server.load)
  assert((await call(name, args)).text === reply.text)
  await assert.rejects(call(name, { text:args.text + 'x' }), unavailable)
  assert.equal(server.seen.length, 1)
})

test('descriptor lookup timing out cannot initiate a late write', async t => {
  const server = await fixture(t, socket => socket.end())
  const pending = Promise.withResolvers()
  const call = createMailRequest(() => pending.promise, 20)
  await assert.rejects(call('proton_send', {}), unavailable)
  pending.resolve(server.load())
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(server.closed.length, 0)
})

test('EOF, exact framing, canonical base64, valid UTF-8 and a JSON object are required', async t => {
  const ok = result({ total:1 })
  const bad = [
    '', 'ERROR PRIVATE_CANARY\n', ok.slice(0, -1), ok.trim() + '\r\n', ok + ok, ok + 'x',
    'RESULT e31=\n', 'RESULT e30\n', 'RESULT e30= \n', 'RESULT ' + 'A'.repeat(1048577) + '\n',
    'RESULT ' + Buffer.from('{"a":1e999}').toString('base64') + '\n',
    'RESULT ' + Buffer.from('{"x":"\xff"}', 'latin1').toString('base64') + '\n',
    result(null), result([]), result('PRIVATE_CANARY'),
  ]
  const server = await fixture(t, socket => socket.end(bad.shift()))
  const call = createMailRequest(server.load)
  const count = bad.length
  for (let i = 0; i < count; i++) await assert.rejects(call('proton_search', {}), unavailable)
  assert.equal(server.seen.length, count)
})

test('a lost reply never retries and distinguishes reads from possibly applied changes', async t => {
  const server = await fixture(t, socket => socket.end('PRIVATE_CANARY\n'))
  const call = createMailRequest(server.load)
  const reads = ['proton_inbox_counts', 'proton_folders', 'proton_search', 'proton_settings']
  const writes = ['proton_read', 'proton_configure', 'proton_organize', 'proton_mailbox',
    'proton_purge', 'proton_draft', 'proton_send']
  for (const name of reads) await assert.rejects(call(name, {}), unavailable)
    await assert.rejects(call('proton_read', {readOnly:true}), unavailable)
  for (const name of writes) {
    const response = await call(name, {})
    assert.equal(response.status, 'unknown')
    assert.equal(response.retry, false)
    assert.match(response.advice, /Do not retry automatically/)
    assert.doesNotMatch(JSON.stringify(response), /PRIVATE_CANARY/)
  }
    assert.equal(server.seen.length, reads.length + writes.length + 1)
})

test('a stalled reply after a complete line cannot bypass the overall deadline', async t => {
  const server = await fixture(t, socket => socket.write(result({ status:'ok' })))
  const call = createMailRequest(server.load, 500)
  const response = await call('proton_send', {})
  assert.equal(response.status, 'unknown')
  assert.equal(response.retry, false)
  assert.equal(server.seen.length, 1)
})
