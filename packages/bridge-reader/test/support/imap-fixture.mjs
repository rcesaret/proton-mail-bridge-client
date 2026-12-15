// Disposable, single-account scripted IMAP fixture. This server supports
// partial MIME fetches and redacts LOGIN before recording the transcript.
// Only the public certificate leaves this module. No disk or environment mail.
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import tls from 'node:tls'

const host = '127.0.0.1'
const openFixtures = new WeakSet()
const CRLF = '\r\n'

// Use native OpenSSL, not the Git for Windows MSYS shim. All keys are ephemeral.
function certificate(ip = host) {
  const native = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'mingw64', 'bin', 'openssl.exe')
  const openssl = process.platform === 'win32' && existsSync(native) ? native : 'openssl'
  const pem = execFileSync(openssl, [
    'req', '-config', '-', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-nodes', '-keyout', '-', '-days', '1', '-subj', '/CN=loopback.invalid',
    '-addext', 'subjectAltName=IP:' + ip,
  ], { input:'[req]\ndistinguished_name=dn\n[dn]\n', encoding:'utf8', stdio:['pipe','pipe','ignore'] })
  const split = pem.indexOf('-----BEGIN CERTIFICATE-----')
  if (split <= 0) throw new Error('Expected an ephemeral OpenSSL certificate')
  return { key: pem.slice(0, split), cert: pem.slice(split) }
}

export const otherPublicCert = () => certificate().cert
export const selectedText = 'Confirmación mañana.\r\nPlease review by Friday.'
const header = 'From: =?UTF-8?Q?Jos=C3=A9?= <jose@example.org>\r\n' +
  'Subject: =?UTF-8?B?QWdlbmRh?=\r\n\t=?UTF-8?Q?_de_Me=CC=81xico?=\r\n\r\n'
const decoy = 'From: other@example.com\r\nSubject: Already read\r\n\r\n'
const marker = 'MIME-BOUNDARY'
const html = { type:'HTML', text:'<p>HTML_CANARY</p>' }
const plain = { type:'PLAIN', text:selectedText }
const file = { type:'PLAIN', text:'ATTACHMENT_CANARY', file:true }

// Build the fixture from actual MIME parts. Structure and selected section
// bytes come from the same objects. The decoy, Bcc and filename must stay out
// of the projected result even though BODYSTRUCTURE exposes the filename.
function multipart(variant) {
  const parts = {
    mixed:[html, plain, file],
    first:[plain, html, file],
    html:[html],
    attachment:[file],
    ambiguous:[plain, plain],
    nested:[{...plain,nested:true},file],
    unsupported:[{...plain,encoding:'BINARY'}],
    oversized:[{...plain,text:'x'.repeat(65_537)}],
    malformed:[{...plain,broken:true}],
    invalidUtf8:[{...plain,text:Buffer.from([0xc3, 0x28])}],
  }[variant]
  const chunks = [Buffer.from(header.slice(0,-2) + 'Bcc: HIDDEN_HEADER_CANARY\r\n' +
    'Content-Type: multipart/mixed; boundary="' + marker + '"\r\n\r\n')]
  const tree = [], sections = []
  for (const part of parts) {
    const bytes = Buffer.from(part.text)
    const encoding = part.encoding ?? '8BIT'
    const disposition = part.file ? 'ATTACHMENT' : 'INLINE'
    const filename = part.file ? ' ("FILENAME" "FILENAME_CANARY.txt")' : ' NIL'
    const type = 'text/' + part.type.toLowerCase() + '; charset=utf-8'
    chunks.push(Buffer.from('--' + marker + CRLF + 'Content-Type: ' + type + CRLF +
      'Content-Disposition: ' + disposition + (part.file ? '; filename="FILENAME_CANARY.txt"' : '') + CRLF +
      'Content-Transfer-Encoding: ' + encoding + CRLF + CRLF), bytes, Buffer.from(CRLF))
    const node = '("TEXT" "' + part.type + '" ("CHARSET" "UTF-8") NIL NIL "' + encoding + '" ' +
      bytes.length + ' ' + bytes.toString().split(CRLF).length + ' NIL ("' + disposition + '"' + filename + '))'
    tree.push(part.nested ? '(' + node + ' "ALTERNATIVE")' : part.broken ? '(NIL)' : node)
    sections.push(bytes)
  }
  chunks.push(Buffer.from('--' + marker + '--' + CRLF))
  return { size:Buffer.concat(chunks).length, structure:'(' + tree.join('') + ' "MIXED")', sections }
}

// Restrict the test adapter to running loopback servers created by this module.
export function endpoint(server) {
  if (!openFixtures.has(server)) throw new Error('Expected an active synthetic fixture')
  return { host, port:server.port }
}

export async function startFixture(t, { mode='starttls', variant='mixed', wrongName=false, inspection }={}) {
  const identity = certificate(wrongName ? '127.0.0.2' : host)
  const mail = multipart(variant)
  const sockets = new Set()
  const state = { commands:[], authAttempts:0, logins:0, flags:['\\Flagged','\\Seen'], peers:[] }
  const implicit = mode === 'implicit'
  const listener = implicit ? tls.createServer(identity, onReady) : net.createServer(onReady)
  listener.on('connection', socket => {
    state.peers.push(socket.remoteAddress)
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    socket.setTimeout(5000, () => socket.destroy())
  })
  function onReady(socket) {
    let authenticated = false, examined = false, buffer = ''
    let unselected=false
    const counts=inspection?.countsOnly
    const mailbox=counts ? inspection.mailbox ?? 'Review' : 'Review'
    const fold = text => inspection?.lowercase
      ? text.replace(/^(\*|[A-Z]\d+) (.*)$/,(_,tag,rest)=>tag+' '+rest.toLowerCase())
      : text
    const line = text => socket.write(fold(text) + CRLF)
    const literal = (prefix,bytes) => {
      line(prefix + ' {' + bytes.length + '}')
      socket.write(bytes)
      line(')')
    }
    const read = chunk => {
      buffer += chunk.toString('ascii')
      if (buffer.length > 1024) return socket.destroy()
      if (!buffer.endsWith(CRLF)) return
      const match = /^([A-Z]{1,6}\d+) ([^\r\n]+)\r\n$/.exec(buffer)
      buffer = ''
      if (!match) return socket.destroy()
      const [, tag, request] = match
      const auth = /^(LOGIN|AUTHENTICATE)\b/i.test(request)
      if (auth) state.authAttempts++
      state.commands.push(auth ? 'LOGIN [redacted]' : request)
      const deny = () => line(tag + ' BAD outside fixture contract')
      if (inspection?.plainGreeting && request === 'CAPABILITY' && !socket.encrypted) {
        line('* CAPABILITY IMAP4rev1 STARTTLS')
        return line(tag + ' OK done')
      }
      if (request === 'STARTTLS' && !socket.encrypted && mode !== 'missing') {
        if (mode === 'refused') return line(tag + ' NO upgrade refused')
        line(tag + ' OK negotiate')
        socket.off('data', read)
        socket = new tls.TLSSocket(socket, { ...identity, isServer:true })
        socket.on('error', () => {})
        socket.on('data', read)
        return
      }
      if (!socket.encrypted) return deny()
      if (request==='CAPABILITY' && !authenticated) {
        if (inspection?.encryptedCapability) return inspection.encryptedCapability({tag,line})
        line('* CAPABILITY IMAP4rev1 AUTH=PLAIN')
        return line(tag+' OK done')
      }
      if (counts && request==='CAPABILITY' && authenticated) {
        if (inspection.authenticatedCapability) return inspection.authenticatedCapability({tag,line})
        line('* CAPABILITY IMAP4rev1 UNSELECT')
        return line(tag+' OK done')
      }
      if (auth && !authenticated && request === 'LOGIN "fixture@example.invalid" "synthetic-only"') {
        state.logins++
        authenticated = true
        if (counts) return line(tag+' OK [CAPABILITY IMAP4rev1 UNSELECT] Logged in')
      } else if (!authenticated) return deny()
      else if (counts && !examined && request === 'STATUS "'+mailbox+'" (MESSAGES UNSEEN UIDNEXT UIDVALIDITY)') {
        if (inspection.status) return inspection.status({tag,line,recheck:unselected})
        line('* STATUS "'+mailbox+'" (MESSAGES 2 UNSEEN 1 UIDNEXT 43 UIDVALIDITY 100)')
        return line(tag+' OK STATUS')
      } else if (request === 'EXAMINE "'+mailbox+'"') {
        if (inspection?.examine) {
          const recheck=examined
          examined=true
          return inspection.examine({tag,recheck,line})
        }
        examined = true
        line('* 2 EXISTS')
        if (counts) line('* OK [UIDNEXT 43]')
        line('* OK [UIDVALIDITY 100] stable')
        return line(tag + ' OK [READ-ONLY] examined')
      } else if (counts && examined && request==='UNSELECT') {
        examined=false
        unselected=true
        if (inspection.unselect) return inspection.unselect({tag,line})
        return line(tag+' OK UNSELECT')
      } else if ((examined || unselected) && request === 'LOGOUT') {
        for(let i=0;i<(inspection?.byes??1);i++) line('* BYE')
        return socket.end(fold(tag + ' OK bye') + CRLF)
      } else if (!examined) return deny()
      else if (inspection && request.startsWith('UID SEARCH UID ')) {
        return inspection.search({tag,request,line})
      }
      else if (request === 'UID SEARCH UNSEEN') line('* SEARCH 41')
      else if (request === 'UID FETCH 41:42 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM SUBJECT)]<0.1024>)') {
        const sizes = [mail.size, Buffer.byteLength(decoy + 'UNSELECTED_CANARY')]
        for (const [i, fields] of [header, decoy].entries()) {
          const date = i ? '15-Jan-2026 05:00:00 -0600' : '16-Jan-2026 12:00:00 -0600'
          literal('* ' + (i+1) + ' FETCH (UID ' + (41+i) + ' FLAGS (' + state.flags[i] +
            ') INTERNALDATE "' + date + '" RFC822.SIZE ' + sizes[i] + ' BODY[HEADER.FIELDS (FROM SUBJECT)]<0>',
            Buffer.from(fields).subarray(0,1024))
        }
      } else if (request === 'UID FETCH 41 (UID BODYSTRUCTURE)') {
        line('* 1 FETCH (UID 41 BODYSTRUCTURE ' + mail.structure + ')')
      } else {
        const section = /^UID FETCH 41 \(UID BODY\.PEEK\[(\d+)\]<0\.(\d+)>\)$/.exec(request)
        if (!section) return deny()
        const bytes = mail.sections[Number(section[1])-1]
        if (!bytes || Number(section[2]) > 65536) return deny()
        literal('* 1 FETCH (UID 41 BODY[' + section[1] + ']<0>', bytes.subarray(0,Number(section[2])))
      }
      line(tag + ' OK done')
    }
    socket.on('error', () => {})
    socket.on('data', read)
    if (inspection?.plainGreeting) line('* OK IMAP ready')
    else if (!inspection?.stall) line('* OK [CAPABILITY IMAP4rev1' + (mode === 'missing' || implicit ? '' : ' STARTTLS') + '] ready')
  }
  listener.listen(0,host)
  await once(listener,'listening')
  const fixture = Object.freeze({port:listener.address().port, cert:identity.cert, state, size:mail.size})
  openFixtures.add(fixture)
  t.after(async () => {
    openFixtures.delete(fixture)
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => listener.close(resolve))
  })
  return fixture
}
