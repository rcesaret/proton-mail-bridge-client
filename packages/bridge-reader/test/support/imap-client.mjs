// Test-only client, constrained to active scripted server handles. Implements
// a tiny response grammar, not general IMAP, MIME or RFC 2047 handling.
import net from 'node:net'
import tls from 'node:tls'
import { once } from 'node:events'
import { X509Certificate } from 'node:crypto'
import { endpoint } from './imap-fixture.mjs'

const check = (ok, reason='Unexpected fixture response') => { if (!ok) throw new Error(reason) }
const decode = bytes => new TextDecoder('utf-8', {fatal:true}).decode(bytes).normalize('NFC')
const maxPart = 65_536

// Accept UTF-8 Q and B words and folded whitespace in the scripted headers.
function words(value) {
  const unfolded = value.replace(/\r\n[ \t]+/g,' ').replace(/\?= +(?==\?)/g,'?=')
  const decoded = unfolded.replace(/=\?utf-8\?([QB])\?([^?]+)\?=/gi, (_, type, payload) => {
    if (type.toUpperCase()==='B') {
      const bytes = Buffer.from(payload,'base64')
      check(bytes.toString('base64')===payload)
      return decode(bytes)
    }
    check(!/=(?![0-9A-Fa-f]{2})/.test(payload))
    const bytes = payload.replace(/_/g,' ').replace(/=([0-9a-f]{2})/gi,(_,hex)=>String.fromCharCode(parseInt(hex,16)))
    return decode(Buffer.from(bytes,'latin1'))
  })
  check(!/=\?|\p{Cc}/u.test(decoded))
  return decoded.normalize('NFC')
}

function headers(reply) {
  const prefix = /^\* [12] FETCH \(UID (41|42) FLAGS \(([^)]*)\) INTERNALDATE "([^"]+)" RFC822\.SIZE (\d+) BODY\[HEADER\.FIELDS \(FROM SUBJECT\)\]<0> \{(\d+)\}\r\n/
  const rows = []
  while (reply) {
    const match = prefix.exec(reply)
    check(match && rows.length < 2)
    const [,uid,flags,date,size,length] = match
    check(Number(length) <= 1024 && Number(uid)===41+rows.length)
    const end = match[0].length + Number(length)
    const fields = reply.slice(match[0].length,end)
    check(reply.slice(end,end+3)===')\r\n')
    reply = reply.slice(end+3)
    const values = /^From: ([^\r\n]+)\r\nSubject: ([^\r\n]+(?:\r\n[ \t]+[^\r\n]+)*)\r\n\r\n$/.exec(fields)
    check(values)
    const sender = words(values[1])
    const from = /(?:^|<)([a-z]+@example\.(?:com|org))>?$/.exec(sender)?.[1]
    check(from)
    rows.push({uid:Number(uid), from, subject:words(values[2]),
      receivedAt:new Date(date).toISOString(), size:Number(size), unread:!flags.split(' ').includes('\\Seen')})
  }
  check(rows.length===2)
  return rows
}

// Strict, flat multipart/mixed subset for the synthetic fixtures. Never
// return the MIME tree, including names or parameters, to the consumer.
function section(reply) {
  const match = /^\* 1 FETCH \(UID 41 BODYSTRUCTURE \((.+) "MIXED"\)\)\r\n$/.exec(reply)
  if (!match) return {omitted:'unsupported-structure'}
  const part = /\("TEXT" "(HTML|PLAIN)" \("CHARSET" "UTF-8"\) NIL NIL "([A-Z0-9]+)" (\d+) \d+ NIL \("(INLINE|ATTACHMENT)" (NIL|\("FILENAME" "[A-Za-z0-9_.-]+"\))\)\)/y
  const candidates = []
  let offset=0, number=0
  while (offset < match[1].length) {
    const node=part.exec(match[1])
    if (!node || ++number > 8) return {omitted:'unsupported-structure'}
    offset=part.lastIndex
    if (node[1] !== 'PLAIN' || node[4] !== 'INLINE' || node[5] !== 'NIL') continue
    if (node[2] !== '8BIT') return {omitted:'unsupported-encoding'}
    const size=Number(node[3])
    if (!Number.isSafeInteger(size) || size<1 || size>maxPart) return {omitted:'size-limit'}
    candidates.push({number,size})
  }
  return candidates.length===1 ? candidates[0] : {omitted:'no-unique-inline-plain-part'}
}

async function read(socket, end, limit) {
  let data=''
  for await (const chunk of socket.iterator({destroyOnReturn:false})) {
    check(data.length + chunk.length <= limit, 'Oversized response')
    data+=chunk.toString('latin1')
    if (end.test(data)) return data
  }
  throw new Error('Incomplete response')
}

export async function connectFixture(t, fixture, { mode='starttls', ca=fixture.cert, pin=fixture.cert, now=Date.now }={}) {
  const {host,port} = endpoint(fixture)
  check(['starttls','implicit'].includes(mode))
  let socket=net.connect({host,port})
  t.after(() => { socket.destroy() })
  socket.setTimeout(3000,()=>socket.destroy())
  await once(socket,'connect')
  check(socket.remoteAddress===host && socket.remotePort===port && socket.localAddress===host,
    'Wrong loopback peer')
  let seq=0
  async function command(line,limit=4096) {
    const tag='A'+(++seq)
    check(!/[\r\n]/.test(line))
    socket.write(tag+' '+line+'\r\n')
    const end=new RegExp('(?:^|\\r\\n)'+tag+' (OK|BAD|NO) [^\\r\\n]*\\r\\n$')
    const reply=await read(socket,end,limit)
    const done=end.exec(reply)
    check(done[1]==='OK','Command refused')
    if (line.startsWith('EXAMINE ')) check(reply.includes(tag+' OK [READ-ONLY]'),'Expected read-only mailbox')
    return reply.slice(0,reply.lastIndexOf(tag+' OK '))
  }
  if (mode==='starttls') {
    const greeting=await read(socket,/\r\n$/,512)
    check(/^\* OK \[CAPABILITY IMAP4rev1 STARTTLS\]/.test(greeting),'STARTTLS unavailable')
    await command('STARTTLS')
  }
  socket=tls.connect({socket,host,ca,rejectUnauthorized:true,minVersion:'TLSv1.2'})
  await once(socket,'secureConnect',{signal:AbortSignal.timeout(3000)})
  const leaf=socket.getPeerX509Certificate()
  check(socket.authorized && leaf?.checkIP(host)===host,'Wrong service identity')
  check(leaf.raw.equals(new X509Certificate(pin).raw),'Changed leaf certificate')
  const time=now()
  check(time>=Date.parse(leaf.validFrom) && time<=Date.parse(leaf.validTo),'Outside validity interval')
  if (mode==='implicit') check(/^\* OK /.test(await read(socket,/\r\n$/,512)))
  await command('LOGIN "fixture@example.invalid" "synthetic-only"')
  const selected=await command('EXAMINE "Review"')
  check(selected.includes('[UIDVALIDITY 100]'))
  return Object.freeze({
    async headers() {
      return headers(await command('UID FETCH 41:42 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM SUBJECT)]<0.1024>)'))
    },
    async unread() { return (await command('UID SEARCH UNSEEN')).trim() },
    async peek(uid) {
      check(uid===41, 'Outside synthetic selection')
      const part=section(await command('UID FETCH 41 (UID BODYSTRUCTURE)'))
      if (part.omitted) return {...part,openInProton:true}
      const {number,size}=part
      const reply=await command('UID FETCH 41 (UID BODY.PEEK['+number+']<0.'+size+'>)',size+256)
      const prefix='* 1 FETCH (UID 41 BODY['+number+']<0> {'+size+'}\r\n'
      check(reply.startsWith(prefix) && reply.length===prefix.length+size+3 && reply.endsWith(')\r\n'))
      try {
        const text=decode(Buffer.from(reply.slice(prefix.length,-3),'latin1'))
        check(!text.includes('\0'))
        const characters=[...text]
        return {text:characters.slice(0,8000).join(''),truncated:characters.length>8000,
          returnedCharacters:Math.min(characters.length,8000)}
      } catch {
        return {omitted:'invalid-text',openInProton:true}
      }
    },
    async close() { await command('LOGOUT') },
  })
}
