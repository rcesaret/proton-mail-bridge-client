// Owner-side, one-shot inspection. There is deliberately no CLI, MCP tool,
// environment loader, raw command interface or persisted state. Tested on
// disposable loopback fixtures only. No message headers or bodies are fetched.
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import net from 'node:net'
import tls from 'node:tls'

const host = '127.0.0.1'
const maxUid = 0xffffffff
const check = ok => { if (!ok) throw new Error('Invalid response') }
const bounded = (n, low, high) => Number.isInteger(n) && n >= low && n <= high
const validString = (s,max) => typeof s === 'string' && s.length <= max && /^[\x20-\x7e]+$/.test(s)
const quote = value => '"' + value.replace(/["\\]/g,'\\$&') + '"'

function record(value, keys) {
  check(value && Object.getPrototypeOf(value) === Object.prototype)
  check(Reflect.ownKeys(value).every(k => keys.includes(k) && 'value' in Object.getOwnPropertyDescriptor(value,k)))
  return {...value}
}

function certificate(pem) {
  check(typeof pem === 'string' && pem.length <= 32768 &&
    /^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(pem))
  return new X509Certificate(pem)
}

function interval(value) {
  const {afterUid,throughUid} = record(value,['afterUid','throughUid'])
  check(bounded(afterUid,0,maxUid) && bounded(throughUid,afterUid,Math.min(afterUid+250,maxUid)))
  return Object.freeze({afterUid,throughUid})
}

function configuration(options) {
  const { port,mode,ca,pin,mailbox,credentials,timeoutMs=5000,range,planRange,countsOnly=false } =
    record(options,['port','mode','ca','pin','mailbox','credentials','timeoutMs','range','planRange','countsOnly'])
  check(bounded(port,1,65535) && (mode === 'implicit' || mode === 'starttls'))
  check(typeof credentials === 'function' && bounded(timeoutMs,1,30000))
  check(typeof countsOnly==='boolean' && (!countsOnly || (range===undefined && planRange===undefined)))
  // A literal ASCII mailbox, not a pattern or modified UTF-7 name.
  check(validString(mailbox,128) && mailbox.split('/').every(part =>
    /^[A-Za-z0-9][A-Za-z0-9._ -]*$/.test(part) && part.trim() === part))
  const request = {port,mode,mailbox,credentials,timeoutMs,countsOnly,ca:certificate(ca).toString(),pin:certificate(pin).raw}
  if (range !== undefined) request.range = interval(range)
  if (planRange !== undefined) {
    check(range === undefined && typeof planRange === 'function')
    request.planRange=planRange
  }
  return Object.freeze(request)
}

// Supported operations have only short ASCII line responses. Reject literals,
// extra frames, partial lines, unexpected tags and excessive bytes *before*
// converting any of the response to application data. No pipelining.
async function reply(socket, tag=null) {
  const data = Buffer.alloc(8192)
  let used=0, start=0
  const lines=[]
  for await (const chunk of socket.iterator({destroyOnReturn:false})) {
    check(chunk.length <= data.length-used)
    const offset=used
    used+=chunk.copy(data,used)
    for (let i=offset;i<used;i++) {
      if (data[i]!==10) continue
      check(i>start && data[i-1]===13 && i-start<=4097 && lines.length<32)
      const line=data.toString('latin1',start,i-1)
      check(/^[\x20-\x7e]+$/.test(line) && !/\{\d+\+?\}$/.test(line))
      start=i+1
      if (tag===null || line.startsWith(tag+' ')) {
        check(start===used)
        // Tags match byte for byte. Only the protocol keywords fold case.
        if (tag!==null) check(/^OK /i.test(line.slice(tag.length+1)))
        return {lines,done:line}
      }
      check(line.startsWith('* '))
      lines.push(line)
    }
  }
  check(false)
}

function selection({lines,done}) {
  // RFC 9051 §6.3.3. A tagged READ-ONLY response is mandatory.
  check(/^[A-Z]\d+ OK \[READ-ONLY\](?: |$)/i.test(done))
  const result = {uidNext:null}
  for (const line of lines) {
    const n=/^\* (0|[1-9]\d{0,9}) EXISTS$/i.exec(line)
    const code=/^\* OK \[(UIDVALIDITY|UIDNEXT) ([1-9]\d{0,9})\](?: |$)/i.exec(line)
    if (n) {
      check(result.exists===undefined && Number(n[1])<=maxUid)
      result.exists=Number(n[1])
    } else if (code) {
      const field=code[1].toUpperCase()==='UIDVALIDITY'?'generation':'uidNext'
      check(result[field]==null && Number(code[2])<=maxUid)
      result[field]=field==='generation'?code[2]:Number(code[2])
    } else {
      check(/^\* (?:\d+ RECENT|FLAGS \([^()]*\)|OK \[(?:UNSEEN \d+|PERMANENTFLAGS \([^()]*\)|HIGHESTMODSEQ \d+|NOMODSEQ|CLOSED)\](?: .*)?)$/i.test(line))
    }
  }
  check(result.exists!==undefined && result.generation!==undefined)
  check(result.uidNext===null || result.uidNext>result.exists)
  return result
}

// The UNSEEN response code to EXAMINE denotes the first unread sequence
// number. Only STATUS UNSEEN supplies an aggregate unread count.
function mailboxCounts({lines,done},mailbox) {
  check(lines.length===1 && !/^[A-Z]\d+ OK +\[/i.test(done))
  const match=/^\* STATUS "([^"]+)" \(([^()]+)\)$/i.exec(lines[0])
  check(match && (match[1]===mailbox || (mailbox.toUpperCase()==='INBOX' && match[1].toUpperCase()==='INBOX')))
  const tokens=match[2].toUpperCase().split(' ')
  check(tokens.length===8)
  const fields=new Map()
  for (let i=0;i<tokens.length;i+=2) {
    const key=tokens[i],value=tokens[i+1]
    check(!fields.has(key) && /^(0|[1-9]\d{0,9})$/.test(value) && Number(value)<=maxUid)
    fields.set(key,Number(value))
  }
  const exists=fields.get('MESSAGES'),unread=fields.get('UNSEEN')
  const uidNext=fields.get('UIDNEXT'),generation=fields.get('UIDVALIDITY')
  check(bounded(unread,0,exists) && bounded(exists,0,uidNext-1) && bounded(generation,1,maxUid))
  return {exists,unread,uidNext,generation:String(generation)}
}

function inventory({lines,done}, range, status) {
  // Gluon can flag a pending expunge in a successful tagged SEARCH response.
  // Never advance a checkpoint on a result with an unhandled response code.
  check(!/^[A-Z]\d+ OK +\[/i.test(done))
  check(lines.length===1 && /^\* SEARCH(?: [1-9]\d{0,9})*$/i.test(lines[0]))
  const uids=lines[0].split(' ').slice(2).map(Number)
  check(uids.length<=status.exists && new Set(uids).size===uids.length)
  check(uids.every(uid=>uid>range.afterUid && uid<=range.throughUid))
  // Any messages outside the interval must fit below UIDNEXT in remaining slots.
  const outside=status.uidNext-1-(range.throughUid-range.afterUid)
  check(status.exists-uids.length<=outside)
  return Object.freeze(uids.sort((a,b)=>a-b))
}

/**
 * Inspect one mailbox on IPv4 loopback. The caller supplies independently
 * trusted public PEM certificates (ca, pin) and an async credentials callback
 * returning {username,password}. The optional finite UID interval is open on
 * the left and closed on the right. Instead of a fixed range, the owner may
 * supply planRange(generation, upperUid) to return {afterUid,throughUid}
 * inside this connection. UIDNEXT minus one is an upper bound, not a count.
 * With countsOnly, two matching STATUS results must bracket a read-only
 * selection. Only aggregate counts and read-only/sync status are returned.
 * Status by itself certifies no UID inventory or upstream synchronization.
 * Unsupported servers and uncertain outcomes fail closed without raw errors.
 */
export async function inspectBridge(options) {
  let socket,timer,expired=false,stage='CONFIG'
  try {
    const config=configuration(options)
    const deadline=performance.now()+config.timeoutMs
    function current() {
      if (performance.now()>=deadline) expired=true
      check(!expired && !socket.destroyed)
    }
    async function inspect() {
      stage='CONNECT'
      socket=net.connect({host,port:config.port,family:4})
      socket.on('error',()=>{})
      await once(socket,'connect')
      check(socket.localAddress===host && socket.remoteAddress===host && socket.remotePort===config.port)
      let sequence=0
      async function command(line) {
        current()
        check(!/[\r\n]/.test(line))
        const tag='A'+(++sequence)
        socket.write(tag+' '+line+'\r\n')
        return reply(socket,tag)
      }
      async function greeting() {
        const {done}=await reply(socket)
        check(/^\* OK /i.test(done))
        return done
      }
      async function capabilities() {
        const {lines}=await command('CAPABILITY')
        check(lines.length===1 && /^\* CAPABILITY(?: [^ ]+)+$/i.test(lines[0]))
        return new Set(lines[0].split(' ').slice(2).map(token=>token.toUpperCase()))
      }
      if (config.mode==='starttls') {
        stage='STARTTLS'
        const hello=await greeting()
        const offered=/^\* OK \[CAPABILITY ([^\]]+)\]/i.exec(hello)?.[1]
        check(offered ? offered.toUpperCase().split(' ').includes('STARTTLS') : (await capabilities()).has('STARTTLS'))
        check((await command('STARTTLS')).lines.length===0)
      }
      stage='TLS'
      current()
      socket=tls.connect({socket,host,ca:config.ca,rejectUnauthorized:true,minVersion:'TLSv1.2'})
      socket.on('error',()=>{})
      await once(socket,'secureConnect')
      const peer=socket.getPeerX509Certificate()
      check(socket.authorized && peer?.checkIP(host)===host && peer.raw.equals(config.pin))
      if (config.mode==='implicit') await greeting()
      // Discard any pre-upgrade capabilities. Only the counts-only path
      // also accepts an IMAP4rev2-only server.
      stage='CAPABILITY'
      const secure=await capabilities()
      check((secure.has('IMAP4REV1') || (config.countsOnly && secure.has('IMAP4REV2'))) && !secure.has('LOGINDISABLED'))
      current()
      stage='CREDENTIALS'
      const obtain=config.credentials
      const credentials=record(await obtain(),['username','password'])
      check(validString(credentials.username,254) && validString(credentials.password,256))
      current()
      stage='LOGIN'
      const login=await command('LOGIN '+quote(credentials.username)+' '+quote(credentials.password))
      check(login.lines.every(line=>/^\* CAPABILITY /i.test(line)))
      const counts=async()=>mailboxCounts(await command('STATUS '+quote(config.mailbox)+
        ' (MESSAGES UNSEEN UIDNEXT UIDVALIDITY)'),config.mailbox)
      let first
      if (config.countsOnly) {
        // Gluon advertises UNSELECT after authentication. Never substitute CLOSE.
        stage='CAPABILITY'
        const authenticated=await capabilities()
        check(authenticated.has('IMAP4REV2') || (authenticated.has('IMAP4REV1') && authenticated.has('UNSELECT')))
        stage='STATUS'
        first=await counts()
      }
      stage='EXAMINE'
      const examine=async()=>selection(await command('EXAMINE '+quote(config.mailbox)))
      const before=await examine()
      let observed=before
      if (config.countsOnly) {
        check(first.generation===before.generation && first.uidNext===before.uidNext && first.exists===before.exists)
        stage='UNSELECT'
        const unselected=await command('UNSELECT')
        check(!unselected.lines.length && !/^[A-Z]\d+ OK +\[/i.test(unselected.done))
        stage='RECHECK'
        const last=await counts()
        check(last.generation===first.generation && last.uidNext===first.uidNext &&
          last.exists===first.exists && last.unread===first.unread)
        observed={exists:first.exists,unread:first.unread}
      }
      const result={...observed,readOnly:true,upstreamSync:'unknown'}
      if (config.range || config.planRange) {
        stage='INVENTORY'
        check(before.uidNext!==null)
        current()
        const plan=config.planRange
        const range=plan ? interval(await plan(before.generation,before.uidNext-1)) : config.range
        current()
        const {afterUid,throughUid}=range
        check(throughUid<before.uidNext)
        // A reversed IMAP sequence set still fetches data. Never issue a
        // search when the open-left range has zero width.
        const uids=afterUid===throughUid || before.exists===0 ? Object.freeze([]) :
          inventory(await command('UID SEARCH UID '+(afterUid+1)+':'+throughUid),range,before)
        stage='RECHECK'
        const after=await examine()
        check(after.generation===before.generation && after.uidNext===before.uidNext && after.exists===before.exists)
        result.inventory=Object.freeze({afterUid,throughUid,generationAfter:after.generation,uids})
      }
      stage='LOGOUT'
      const goodbye=await command('LOGOUT')
      check(goodbye.lines.length===1 && /^\* BYE(?: |$)/i.test(goodbye.lines[0]))
      if (performance.now()>=deadline) {expired=true;check(false)}
      return Object.freeze(result)
    }
    // One hard wall for the entire operation, including slow peer, callback
    // and teardown. Individual reads or partial frames never renew the budget.
    const timeout=new Promise((_,reject)=>{
      timer=setTimeout(()=>{expired=true;socket?.destroy();reject(new Error('Timeout'))},config.timeoutMs)
    })
    return await Promise.race([inspect(),timeout])
  } catch {
    const code=expired?'TIMEOUT':stage
    throw Object.assign(new Error('Read-only Bridge inspection failed'),{code})
  } finally {
    clearTimeout(timer)
    socket?.destroy()
  }
}
