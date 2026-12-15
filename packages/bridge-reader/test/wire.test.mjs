// Independent test client + loopback IMAP fixture. These are protocol proofs,
// not a live Bridge connection, production ImapFlow transport or an MCP host.
import assert from 'node:assert/strict'
import test from 'node:test'
import {fixture, message} from '../src/mailbox.mjs'
import {createSession} from '../src/session.mjs'
import {connectFixture} from './support/imap-client.mjs'
import {startFixture, selectedText, otherPublicCert} from './support/imap-fixture.mjs'

const metadata = 'UID FETCH 41:42 (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM SUBJECT)]<0.1024>)'
const structure = 'UID FETCH 41 (UID BODYSTRUCTURE)'
const auth = ['LOGIN [redacted]', 'EXAMINE "Review"']
const unseen = 'UID SEARCH UNSEEN'
const section = number => 'UID FETCH 41 (UID BODY.PEEK['+number+']<0.'+Buffer.byteLength(selectedText)+'>)'

for (const mode of ['starttls','implicit']) {
  test('wire '+mode+': bounded metadata, folded RFC 2047, one authorized inline MIME part',async t=>{
    const first = mode==='implicit'
    const server=await startFixture(t,{mode,variant:first?'first':'mixed'})
    const {state}=server
    const flags=[...state.flags]
    const client=await connectFixture(t,server,{mode})
    assert.deepEqual(state.peers,['127.0.0.1'])
    assert.equal(state.logins,1)
    assert.equal(await client.unread(),'* SEARCH 41')
    const rows=await client.headers()
    const prefix=[...(first?[]:['STARTTLS']),...auth,unseen,metadata]
    assert.deepEqual(state.commands,prefix)
    assert.deepEqual(rows[0],{uid:41,from:'jose@example.org',subject:'Agenda de México',
      receivedAt:'2026-01-16T18:00:00.000Z',size:server.size,unread:true})
    assert.equal(rows[1].unread,false)
    assert.doesNotMatch(JSON.stringify(rows),/CANARY|mañana/)

    // Replay the received projection through the real synchronous lab session.
    // Mirror its authorized peek to the independent async test client. A denied
    // or replayed request must not reach the test adapter at all.
    const box=fixture(rows.map(row=>message(row.uid,{...row,text:row.uid===41?selectedText:'UNSELECTED_CANARY'})))
    const localPeek=box.peek
    const calls=[]
    box.peek=uid=>{
      calls.push(client.peek(uid))
      return localPeek(uid)
    }
    const session=createSession({box,profile:'text'})
    t.after(()=>session.close())
    const summary=session.call('mail_count')
    assert.deepEqual([summary.total,summary.unread],[2,1])
    const {rows:matches}=session.call('mail_list',{from:'jose@example.org',subjectContains:'Me\u0301xico'})
    assert.equal(matches.length,1)
    const handle=matches[0].handle
    const read=()=>session.call('mail_read_text',{handle})
    assert.throws(read)
    assert.equal(calls.length,0)
    assert.deepEqual(state.commands,prefix)
    session.select([handle])
    const projected=read()
    const selected=await calls[0]
    assert.deepEqual(projected,{untrusted:true,handle,...selected})
    assert.equal(selected.text,selectedText)
    assert.doesNotMatch(JSON.stringify([matches,selected,state.commands]),/CANARY|synthetic-only|fixture@/)
    assert.throws(read)
    assert.equal(calls.length,1)
    assert.equal(await client.unread(),'* SEARCH 41')
    await client.close()
    // The fixture is a bounded grammar and does not implement all IMAP side
    // effects. Assert exact commands independently of the unchanged flags.
    assert.deepEqual(state.commands,[...prefix,structure,section(first?1:2),unseen,'LOGOUT'])
    assert.deepEqual(state.flags,flags)
  })

  for (const reason of ['wrong trust','changed leaf','wrong identity','past validity']) {
    test('wire '+mode+': '+reason+' blocks authentication',async t=>{
      const server=await startFixture(t,{mode,wrongName:reason==='wrong identity'})
      const options={mode}
      let failure
      if(reason==='wrong trust'){
        options.ca=otherPublicCert()
        failure={code:'DEPTH_ZERO_SELF_SIGNED_CERT'}
      }else if(reason==='changed leaf'){
        // Even a trusted replacement must fail independently of the CA.
        options.pin=otherPublicCert()
        failure=/Changed leaf certificate/
      }else if(reason==='wrong identity'){
        failure={code:'ERR_TLS_CERT_ALTNAME_INVALID'}
      }else{
        // Exercise the validity check at a simulated time after this leaf expires.
        options.now=()=>Date.now()+3*86400_000
        failure=/Outside validity interval/
      }
      await assert.rejects(connectFixture(t,server,options),failure)
      assert.equal(server.state.authAttempts,0)
      assert.deepEqual(server.state.commands,mode==='implicit'?[]:['STARTTLS'])
    })
  }
}

for(const mode of ['missing','refused']){
  test('wire: STARTTLS '+mode+' never falls back to plaintext',async t=>{
    const server=await startFixture(t,{mode})
    await assert.rejects(connectFixture(t,server),mode==='missing'?/STARTTLS unavailable/:/Command refused/)
    assert.equal(server.state.authAttempts,0)
    assert.deepEqual(server.state.commands,mode==='missing'?[]:['STARTTLS'])
  })
}

for(const [variant,omitted] of Object.entries({
  html:'no-unique-inline-plain-part',attachment:'no-unique-inline-plain-part',
  ambiguous:'no-unique-inline-plain-part',nested:'unsupported-structure',
  unsupported:'unsupported-encoding',oversized:'size-limit',malformed:'unsupported-structure',
  invalidUtf8:'invalid-text',
})){
  test('wire: '+variant+' returns an omission without fallback',async t=>{
    const server=await startFixture(t,{variant})
    const client=await connectFixture(t,server)
    await assert.rejects(client.peek(42),/Outside synthetic selection/)
    assert.deepEqual(await client.peek(41),{omitted,openInProton:true})
    await client.close()
    const payload=variant==='invalidUtf8'?['UID FETCH 41 (UID BODY.PEEK[1]<0.2>)']:[]
    assert.deepEqual(server.state.commands,['STARTTLS',...auth,structure,...payload,'LOGOUT'])
  })
}
