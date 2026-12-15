// Stdio adapter for the time-limited Windows owner session. No Bridge login,
// mailbox configuration, message fields or command strings from the agent.
import { once } from 'node:events'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import net from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '../src/protocol.mjs'

const host = '127.0.0.1'
const name = 'proton_inbox_counts'
const unavailable = () => new Error('Inbox counts unavailable')
const check = ok => { if (!ok) throw unavailable() }
const plain = value => value !== null && typeof value === 'object' &&
  Object.getPrototypeOf(value) === Object.prototype

// Read afresh for each tool call. Limit the actual read even if the file
// changes between the directory lookup and the open. Never echo parse errors.
async function loadDescriptor() {
  const base = join(homedir(), 'AppData', 'Local', 'ProtonReader')
  const path = join(base, 'session.v1')
  check((await lstat(base)).isDirectory())
  const entry = await lstat(path, { bigint:true })
  check(entry.isFile() && entry.nlink === 1n && entry.size > 0n && entry.size <= 1024n)
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  const bytes = Buffer.alloc(1025)
  try {
    const opened = await file.stat({ bigint:true })
    check(opened.isFile() && opened.nlink === 1n && opened.dev === entry.dev &&
      opened.ino === entry.ino && opened.size === entry.size)
    const { bytesRead } = await file.read(bytes)
    check(BigInt(bytesRead) === entry.size)
    const raw = bytes.toString('latin1', 0, bytesRead)
    // No legitimate key or value contains a colon. Reject duplicate fields
    // before JSON.parse can silently replace a previous value.
    check(raw.split(':').length === 4 && /^[\x20-\x7e\t\r\n]+$/.test(raw))
    return JSON.parse(raw)
  } finally {
    bytes.fill(0)
    await file.close()
  }
}

function validate(value) {
  check(plain(value) && Reflect.ownKeys(value).length === 3)
  for (const key of ['port', 'token', 'expiresAt']) {
    const field = Object.getOwnPropertyDescriptor(value, key)
    check(field && 'value' in field)
  }
  const { port, token, expiresAt } = value
  check(Number.isInteger(port) && port >= 1024 && port <= 65535)
  check(typeof token === 'string' && /^[0-9a-f]{64}$/.test(token))
  check(Number.isSafeInteger(expiresAt))
  const remaining = expiresAt - Date.now()
  check(remaining > 0 && remaining <= 30 * 60_000)
  return { port, token, expiresAt, remaining }
}

export async function readCounts(descriptor) {
  let socket, timer
  try {
    const { port, token, expiresAt, remaining } = validate(descriptor)
    const budget = Math.min(25_000, remaining)
    const deadline = performance.now() + budget
    socket = net.connect({ host, port, family:4 })
    socket.on('error', () => {})
    timer = setTimeout(() => socket.destroy(unavailable()), budget)
    await once(socket, 'connect')
    check(socket.localAddress === host && socket.remoteAddress === host && socket.remotePort === port)
    check(performance.now() < deadline && Date.now() < expiresAt)
    socket.write('COUNTS ' + token + '\n')
    // Wait for EOF. A second line or trailing bytes invalidate the whole call.
    let data = ''
    for await (const chunk of socket) {
      check(data.length + chunk.length <= 64)
      data += chunk.toString('latin1')
    }
    const now = Date.now()
    check(socket.readableEnded && performance.now() < deadline && now < expiresAt)
    const match = /^COUNTS (0|[1-9]\d{0,9}) (0|[1-9]\d{0,9}) ([1-9]\d{0,15})\n$/.exec(data)
    check(match)
    const [total, unread, stamp] = match.slice(1).map(Number)
    check(total <= 0xffffffff && unread <= total)
    check(now - stamp < 45_000 && stamp <= now + 2_000 && stamp < expiresAt)
    return { source:'Proton Mail Bridge', scope:'INBOX', readOnly:true,
      asOf:new Date(stamp).toISOString(), total, unread, upstreamSync:'unknown' }
  } catch {
    throw unavailable()
  } finally {
    clearTimeout(timer)
    socket?.destroy()
  }
}

export function createLiveSession(load = loadDescriptor) {
  return {
    tools:[{
      name,
      description:'Read total and unread message counts for INBOX only through the current owner session. Report asOf. Upstream sync is unknown. An unavailable count is not zero. Do not retry automatically.',
      inputSchema:{ type:'object', properties:{}, additionalProperties:false },
    }],
    async call(tool, args = {}) {
      check(tool === name && plain(args) && Reflect.ownKeys(args).length === 0)
      try { return await readCounts(await load()) }
      catch { throw unavailable() }
    },
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) process.exitCode = 2
  else {
    try { await serve({ session:createLiveSession() }) }
    catch { process.exitCode = 1 }
  }
}
