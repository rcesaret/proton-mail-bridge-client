// One pinned loopback TLS connection per request. Only the Windows owner
// process handles the Bridge login. The MCP side receives a local capability.
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import tls from 'node:tls'

const host = '127.0.0.1'
const maxDescriptor = 1024
const maxRequest = 98304
const maxReply = 1048576
// proton_read can set a flag depending on the owner's mark-on-open setting.
const reads = new Set(['proton_inbox_counts', 'proton_folders', 'proton_search', 'proton_settings'])
const check = ok => { if (!ok) throw new Error('Mail unavailable') }
const plain = value => value !== null && typeof value === 'object' &&
  Object.getPrototypeOf(value) === Object.prototype

async function loadDescriptor() {
  let dir = homedir()
  check(isAbsolute(dir) && (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(dir)))
  for (const component of ['', 'AppData', 'Local', 'ProtonReader']) {
    dir = join(dir, component)
    const entry = await lstat(dir)
    check(entry.isDirectory() && !entry.isSymbolicLink())
  }
  const path = join(dir, 'mail.session')
  const entry = await lstat(path, { bigint:true })
  check(entry.isFile() && !entry.isSymbolicLink() && entry.nlink === 1n &&
    entry.size > 0n && entry.size <= BigInt(maxDescriptor))
  check(relative(path, await realpath(path)) === '')
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  const bytes = Buffer.alloc(maxDescriptor + 1)
  try {
    const opened = await file.stat({ bigint:true })
    check(opened.isFile() && opened.nlink === 1n && opened.dev === entry.dev &&
      opened.ino === entry.ino && opened.size === entry.size)
    const { bytesRead } = await file.read(bytes)
    check(BigInt(bytesRead) === entry.size)
    return bytes.toString('latin1', 0, bytesRead)
  } finally {
    bytes.fill(0)
    await file.close()
  }
}

function parseDescriptor(text) {
  // Keys and values are plain ASCII with no escapes or embedded colons.
  // Count fields before parsing so duplicate keys cannot be silently replaced.
  check(typeof text === 'string' && text.length <= maxDescriptor &&
    /^[\x20-\x7e\t\r\n]+$/.test(text) && !text.includes('\\') && text.split(':').length === 4)
  const value = JSON.parse(text)
  check(plain(value) && Object.keys(value).sort().join(',') === 'pin,port,token')
  const { port, token, pin } = value
  check(Number.isInteger(port) && port >= 1024 && port <= 65535)
  for (const field of [token, pin]) check(typeof field === 'string' && /^[0-9a-f]{64}$/.test(field))
  return { port, token, pin }
}

async function result(socket) {
  // Do not accept a valid prefix before EOF. The owner ends its TLS stream
  // after one response. Use latin1 to preserve high bits for strict rejection.
  let line = ''
  for await (const chunk of socket) {
    check(line.length + chunk.length <= maxReply + 8)
    line += chunk.toString('latin1')
  }
  check(socket.readableEnded && line.startsWith('RESULT ') && line.endsWith('\n'))
  const encoded = line.slice(7, -1)
  const bytes = Buffer.from(encoded, 'base64')
  // Buffer.from accepts whitespace, truncated padding and URL-safe variants.
  check(bytes.toString('base64') === encoded)
  const json = new TextDecoder('utf-8', { fatal:true, ignoreBOM:true }).decode(bytes)
  const reply = JSON.parse(json, (_key, value) => {
    check(typeof value !== 'number' || Number.isFinite(value))
    return value
  })
  check(plain(reply))
  return reply
}

// Tests inject a disposable descriptor and can only shorten the time budget.
// Neither is a tool argument. No cached port, grant, certificate or results.
export function createMailRequest(load, limit = Infinity) {
  return async function request(name, args) {
    const dialog = name === 'proton_send' || name === 'proton_purge'
    const budget = Math.min(limit, dialog ? 115_000 : 45_000)
    const deadline = performance.now() + budget
    let socket, timer, submitted = false, expired = false
    const current = () => check(!expired && performance.now() < deadline)
    async function exchange() {
      check(typeof name === 'string' && /^proton_[a-z_]+$/.test(name) && plain(args))
      const payload = Buffer.from(JSON.stringify({ name, args }), 'utf8').toString('base64')
      check(payload.length <= maxRequest)
      const { port, token, pin } = parseDescriptor(await load())
      current()
      // This is a private, ephemeral self-signed leaf. Its exact DER digest
      // from the owner's file is the trust anchor, independent of OS roots.
      socket = tls.connect({ host, port, family:4, minVersion:'TLSv1.2', rejectUnauthorized:false })
      socket.disableRenegotiation()
      socket.on('error', () => {})
      await once(socket, 'secureConnect')
      check(socket.remoteAddress === host && socket.localAddress === host && socket.remotePort === port)
      const leaf = socket.getPeerX509Certificate()
      check(leaf && createHash('sha256').update(leaf.raw).digest('hex') === pin &&
        leaf.validFromDate.getTime() <= Date.now() && Date.now() < leaf.validToDate.getTime())
      current()
      check(!socket.destroyed && socket.writable && !socket.readableEnded)
      socket.write('MAIL ' + token + ' ' + payload + '\n', 'ascii')
      submitted = true
      const reply = await result(socket)
      current()
      return reply
    }
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => { expired = true; reject(new Error('Mail unavailable')) }, budget)
      })
      return await Promise.race([exchange(), timeout])
    } catch {
      if (submitted && !reads.has(name) && !(name === 'proton_read' && args.readOnly === true)) return {
        status:'unknown', retry:false,
        advice:'The change may have completed. Do not retry automatically. Verify in Proton Mail first.',
      }
      throw new Error('Mail unavailable')
    } finally {
      clearTimeout(timer)
      socket?.destroy()
    }
  }
}

export const request = createMailRequest(loadDescriptor)
