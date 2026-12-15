import test from 'node:test'
import assert from 'node:assert/strict'
import {inspectBridge} from '../src/bridge-connection.mjs'
import {startFixture} from './support/imap-fixture.mjs'

async function fixture(t,inspection={},mode='starttls') {
  const server=await startFixture(t,{mode,inspection:{countsOnly:true,...inspection}})
  const options={
    port:server.port,mode,ca:server.cert,pin:server.cert,mailbox:inspection.mailbox ?? 'Review',
    credentials:()=>({username:'fixture@example.invalid',password:'synthetic-only'}),countsOnly:true,
  }
  return {options,state:server.state}
}

const counts={exists:2,unread:1,readOnly:true,upstreamSync:'unknown'}
const capability=features=>({tag,line})=>{
  line('* CAPABILITY '+features)
  line(tag+' OK CAPABILITY')
}

for (const mode of ['starttls','implicit']) {
  test('counts only via '+mode+' uses post-login capabilities and no message commands',async t=>{
    const {options,state}=await fixture(t,{mailbox:'INBOX'},mode)
    const flags=[...state.flags]
    const result=await inspectBridge(options)
    assert.deepEqual(result,counts)
    assert.ok(Object.isFrozen(result))
    const status='STATUS "INBOX" (MESSAGES UNSEEN UIDNEXT UIDVALIDITY)'
    assert.deepEqual(state.commands,[...(mode==='starttls'?['STARTTLS']:[]),
      'CAPABILITY','LOGIN [redacted]','CAPABILITY',status,'EXAMINE "INBOX"','UNSELECT',status,'LOGOUT'])
    assert.deepEqual(state.flags,flags)
  })
}

test('counts require a boolean and cannot be combined with a UID inventory',async t=>{
  const {options,state}=await fixture(t)
  for(const bad of [{countsOnly:'true'},{countsOnly:null},{countsOnly:1},
    {range:{afterUid:0,throughUid:2}},{planRange:()=>({afterUid:0,throughUid:2})}]) {
    await assert.rejects(inspectBridge({...options,...bad}),{code:'CONFIG'})
  }
  assert.deepEqual(state.peers,[])
})

test('pre-login UNSELECT and login text cannot replace the authenticated capability check',async t=>{
  const {options,state}=await fixture(t,{
    encryptedCapability:capability('IMAP4rev1 UNSELECT'),authenticatedCapability:capability('IMAP4rev1'),
  })
  await assert.rejects(inspectBridge(options),{code:'CAPABILITY'})
  assert.equal(state.commands.at(-1),'CAPABILITY')
  assert.equal(state.logins,1)
})

test('rev2 includes UNSELECT, STATUS field order is immaterial, EXAMINE UNSEEN is a sequence number',async t=>{
  const {options}=await fixture(t,{
    authenticatedCapability:capability('IMAP4rev2'),
    status({line,tag}) {
      line('* status "Review" (uidvalidity 100 UNSEEN 1 Messages 2 uidnext 43)')
      line(tag+' OK STATUS')
    },
    examine({line,tag}) {
      line('* 2 EXISTS')
      line('* OK [UIDNEXT 43]')
      line('* OK [UIDVALIDITY 100]')
      line('* OK [UNSEEN 2]')
      line(tag+' OK [READ-ONLY] EXAMINE')
    },
  })
  assert.deepEqual(await inspectBridge(options),counts)
})

test('an empty mailbox yields zero counts, independent of UID gaps',async t=>{
  const {options}=await fixture(t,{
    status({line,tag}) {
      line('* STATUS "Review" (MESSAGES 0 UNSEEN 0 UIDNEXT 43 UIDVALIDITY 100)')
      line(tag+' OK STATUS')
    },
    examine({line,tag}) {
      line('* 0 EXISTS')
      line('* OK [UIDNEXT 43]')
      line('* OK [UIDVALIDITY 100]')
      line(tag+' OK [READ-ONLY] EXAMINE')
    },
  })
  assert.deepEqual(await inspectBridge(options),{...counts,exists:0,unread:0})
})

const fields='MESSAGES 2 UNSEEN 1 UIDNEXT 43 UIDVALIDITY 100'
const reply='* STATUS "Review" ('+fields+')'
for (const [reason,response] of [
  ['wrong mailbox',reply.replace('Review','review')],
  ['unquoted mailbox',reply.replace('"Review"','Review')],
  ['duplicate key',reply.replace('UIDNEXT','unseen')],
  ['missing key',reply.replace(' UIDNEXT 43','')],
  ['extra key',reply.replace(')',' RECENT 2)')],
  ['excess unread',reply.replace('UNSEEN 1','UNSEEN 3')],
  ['negative unread',reply.replace('UNSEEN 1','UNSEEN -1')],
  ['noncanonical value',reply.replace('MESSAGES 2','MESSAGES 02')],
  ['invalid UID ceiling',reply.replace('UIDNEXT 43','UIDNEXT 2')],
  ['overflow',reply.replace('UIDNEXT 43','UIDNEXT 4294967296')],
  ['zero generation',reply.replace('UIDVALIDITY 100','UIDVALIDITY 0')],
  ['duplicate response',reply+'\r\n'+reply],
  ['unsolicited event',reply+'\r\n* 3 EXISTS'],
]) {
  test('first STATUS rejects '+reason,async t=>{
    const {options,state}=await fixture(t,{status({tag,line}) {
      line(response)
      line(tag+' OK STATUS')
    }})
    await assert.rejects(inspectBridge(options),{code:'STATUS'})
    assert.match(state.commands.at(-1),/^STATUS /)
  })
}

for (const [from,to] of [['MESSAGES 2','MESSAGES 1'],['UNSEEN 1','UNSEEN 0'],
  ['UIDNEXT 43','UIDNEXT 44'],['UIDVALIDITY 100','UIDVALIDITY 101']]) {
  test('recheck rejects drift in '+from.split(' ')[0],async t=>{
    const {options}=await fixture(t,{status({tag,line,recheck}){
      line(recheck ? reply.replace(from,to) : reply)
      line(tag+' OK STATUS')
    }})
    await assert.rejects(inspectBridge(options),{code:'RECHECK'})
  })
}

for (const [reason,answer] of [
  ['command failure',({tag,line})=>line(tag+' NO disabled')],
  ['unsolicited event',({tag,line})=>{line('* 1 EXPUNGE');line(tag+' OK UNSELECT')}],
  ['warning',({tag,line})=>line(tag+' OK [EXPUNGEISSUED] UNSELECT')],
]) {
  test('UNSELECT rejects '+reason,async t=>{
    const {options,state}=await fixture(t,{unselect:answer})
    await assert.rejects(inspectBridge(options),{code:'UNSELECT'})
    assert.equal(state.commands.at(-1),'UNSELECT')
  })
}

test('consistent STATUS cannot supersede a conflicting EXAMINE',async t=>{
  const {options}=await fixture(t,{examine({line,tag}){
    line('* 3 EXISTS')
    line('* OK [UIDNEXT 43]')
    line('* OK [UIDVALIDITY 100]')
    line(tag+' OK [READ-ONLY] EXAMINE')
  }})
  await assert.rejects(inspectBridge(options),{code:'EXAMINE'})
})

test('matching observations are withheld when LOGOUT is incomplete',async t=>{
  const {options}=await fixture(t,{byes:0})
  await assert.rejects(inspectBridge(options),{code:'LOGOUT'})
})
