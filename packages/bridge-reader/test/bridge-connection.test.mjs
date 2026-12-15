import test from 'node:test'
import assert from 'node:assert/strict'
import {inspectBridge} from '../src/bridge-connection.mjs'
import {startFixture,otherPublicCert} from './support/imap-fixture.mjs'

const synthetic=()=>({username:'fixture@example.invalid',password:'synthetic-only'})
const range={afterUid:0,throughUid:42}
const config=(server,options={})=>({
  port:server.port,mode:'starttls',ca:server.cert,pin:server.cert,
  mailbox:'Review',credentials:synthetic,...options,
})

function inspection({response='* SEARCH 42 41', generation=100, next=43, exists=2, access='READ-ONLY'}={}) {
  return {
    examine({line,tag,recheck}) {
      line('* FLAGS (\\Seen \\Flagged)')
      line('* '+(recheck?exists:2)+' EXISTS')
      line('* OK [UIDVALIDITY '+(recheck?generation:100)+'] stable')
      line('* OK [UIDNEXT '+(recheck?next:43)+'] next')
      line(tag+' OK ['+access+'] examined')
    },
    search({tag,line}) {
      line(response)
      line(tag+' OK done')
    },
  }
}

for (const mode of ['starttls','implicit']) {
  test('inspection '+mode+' returns only status, without inventing a UID ceiling',async t=>{
    const server=await startFixture(t,{mode})
    const result=await inspectBridge(config(server,{mode}))
    assert.deepEqual(result,{exists:2,generation:'100',uidNext:null,upstreamSync:'unknown',readOnly:true})
    assert.deepEqual(server.state.commands,[...(mode==='starttls'?['STARTTLS']:[]),
      'CAPABILITY','LOGIN [redacted]','EXAMINE "Review"','LOGOUT'])
    assert.deepEqual(server.state.peers,['127.0.0.1'])
  })
  test('inspection '+mode+' limits UID inventory and rechecks the same read-only folder',async t=>{
    const server=await startFixture(t,{mode,inspection:inspection()})
    const flags=[...server.state.flags]
    const result=await inspectBridge(config(server,{mode,range}))
    assert.deepEqual(result,{generation:'100',exists:2,uidNext:43,upstreamSync:'unknown',readOnly:true,
      inventory:{...range,uids:[41,42],generationAfter:'100'}})
    assert.deepEqual(server.state.commands,[...(mode==='starttls'?['STARTTLS']:[]),
      'CAPABILITY','LOGIN [redacted]','EXAMINE "Review"','UID SEARCH UID 1:42','EXAMINE "Review"','LOGOUT'])
    assert.deepEqual(flags,server.state.flags)
    assert.doesNotMatch(JSON.stringify(result),/example|synthetic|Review|@/)
  })
}

test('inspection validates all options before opening any socket',async t=>{
  const server=await startFixture(t)
  for (const bad of [{host:'localhost'},{port:0},{port:65536},{mode:'none'},{ca:'not a certificate'},
    {mailbox:'Review\r\n'},{mailbox:'*'},{mailbox:'A/../B'},{username:'fixture'},
    {range:{afterUid:0,throughUid:251}},{range:{afterUid:42,throughUid:41}},
    {timeoutMs:0},{credentials:'not a callback'}]){
    await assert.rejects(inspectBridge(config(server,bad)),{code:'CONFIG'})
  }
  assert.deepEqual(server.state.peers,[])
})

for (const failure of ['pin','trust','identity','missing','refused']) {
  test('inspection never requests credentials on '+failure+' failure',async t=>{
    const upgrade=['missing','refused'].includes(failure)
    const mode=upgrade?failure:'starttls'
    const server=await startFixture(t,{mode,wrongName:failure==='identity'})
    let called=0
    const options=config(server,{credentials:()=>{called++;return synthetic()}})
    if(failure==='pin') options.pin=otherPublicCert()
    if(failure==='trust') options.ca=otherPublicCert()
    await assert.rejects(inspectBridge(options),{code:upgrade?'STARTTLS':'TLS'})
    assert.equal(called,0)
    assert.equal(server.state.authAttempts,0)
  })
}

for (const [reason,opts,code] of [
  ['wrong rights',{access:'READ-WRITE'},'EXAMINE'],
  ['changed generation',{generation:101},'RECHECK'],
  ['expunge',{exists:1},'RECHECK'],
  ['changed UID ceiling',{next:44},'RECHECK'],
  ['duplicate UIDs',{response:'* SEARCH 41 41'},'INVENTORY'],
  ['out of range',{response:'* SEARCH 41 43'},'INVENTORY'],
  ['truncated full inventory',{response:'* SEARCH 41'},'INVENTORY'],
  ['literal',{response:'* SEARCH {10}'},'INVENTORY'],
  ['oversized response',{response:'* SEARCH '+'X'.repeat(9000)},'INVENTORY'],
]){
  test('inspection rejects '+reason,async t=>{
    const server=await startFixture(t,{inspection:inspection(opts)})
    await assert.rejects(inspectBridge(config(server,{range})),{code})
  })
}

test('a finite empty interval is distinct from an empty mailbox',async t=>{
  const server=await startFixture(t,{inspection:inspection({response:'* SEARCH'})})
  const result=await inspectBridge(config(server,{range:{afterUid:7,throughUid:20}}))
  assert.equal(result.exists,2)
  assert.deepEqual(result.inventory.uids,[])
  assert.ok(server.state.commands.includes('UID SEARCH UID 8:20'))
})

test('a plain greeting requires a positive CAPABILITY response before STARTTLS',async t=>{
  const server=await startFixture(t,{inspection:{...inspection(),plainGreeting:true}})
  const result=await inspectBridge(config(server))
  assert.equal(result.uidNext,43)
  assert.deepEqual(server.state.commands,['CAPABILITY','STARTTLS','CAPABILITY','LOGIN [redacted]','EXAMINE "Review"','LOGOUT'])
})

test('a requested UID interval requires a verified ceiling for this generation',async t=>{
  const server=await startFixture(t)
  await assert.rejects(inspectBridge(config(server,{range})),{code:'INVENTORY'})
  assert.deepEqual(server.state.commands,['STARTTLS','CAPABILITY','LOGIN [redacted]','EXAMINE "Review"'])
})

test('credential lines are refused locally and never appear in the transcript',async t=>{
  const server=await startFixture(t)
  const credentials=()=>({...synthetic(),password:'line 1\r\nline 2'})
  await assert.rejects(inspectBridge(config(server,{credentials})),{code:'CREDENTIALS'})
  assert.deepEqual(server.state.commands,['STARTTLS','CAPABILITY'])
  assert.equal(server.state.authAttempts,0)
})

test('the deadline also covers a delayed credential callback',async t=>{
  const server=await startFixture(t)
  let finish
  const credentials=()=>new Promise(resolve=>{finish=resolve})
  await assert.rejects(inspectBridge(config(server,{timeoutMs:1000,credentials})),{code:'TIMEOUT'})
  assert.equal(typeof finish,'function')
  finish(synthetic())
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(server.state.authAttempts,0)
})

test('inspection closes a silent connection before any credentials are requested',async t=>{
  const server=await startFixture(t,{inspection:{stall:true}})
  let called=false
  await assert.rejects(inspectBridge(config(server,{timeoutMs:200,credentials:()=>{called=true;return synthetic()}})),
    {code:'TIMEOUT'})
  assert.equal(called,false)
  assert.equal(server.state.authAttempts,0)
})

test('no secret or raw callback text appears in inspection errors',async t=>{
  const server=await startFixture(t)
  const request=inspectBridge(config(server,{credentials:async()=>{throw new Error('PRIVATE')}}))
  await assert.rejects(request,error=>{
    assert.equal(error.code,'CREDENTIALS')
    assert.doesNotMatch(error.stack+JSON.stringify(error),/PRIVATE|synthetic-only|example.invalid/)
    return true
  })
  assert.equal(server.state.authAttempts,0)
})

for(const mode of ['implicit','starttls']){
  for(const capabilities of ['iMap4Rev1 logInDisableD','IMAP4rev2','AUTH=PLAIN']){
    test(mode+' rejects unsupported encrypted capabilities before any credential request: '+capabilities,async t=>{
      const encryptedCapability=({tag,line})=>{
        line('* CAPABILITY '+capabilities)
        line(tag+' OK complete')
      }
      const server=await startFixture(t,{mode,inspection:{encryptedCapability}})
      let called=0
      const credentials=()=>{called++;return synthetic()}
      await assert.rejects(inspectBridge(config(server,{mode,credentials})),{code:'CAPABILITY'})
      assert.equal(called,0)
      assert.equal(server.state.authAttempts,0)
      assert.deepEqual(server.state.commands,mode==='implicit'?['CAPABILITY']:['STARTTLS','CAPABILITY'])
    })
  }
}

test('case-insensitive protocol keywords with exact reply tags work end to end',async t=>{
  const server=await startFixture(t,{inspection:{...inspection(),lowercase:true}})
  const result=await inspectBridge(config(server,{range}))
  assert.deepEqual(result.inventory.uids,[41,42])
  assert.equal(result.generation,'100')
})

test('a different tag case fails before authentication',async t=>{
  const encryptedCapability=({tag,line})=>{
    line('* CAPABILITY IMAP4rev1')
    line(tag.toLowerCase()+' OK complete')
  }
  const server=await startFixture(t,{inspection:{encryptedCapability}})
  await assert.rejects(inspectBridge(config(server)),{code:'CAPABILITY'})
  assert.equal(server.state.authAttempts,0)
})

for (const byes of [0,2]) {
  test('inspection rejects '+byes+' BYE responses on logout',async t=>{
    const server=await startFixture(t,{inspection:{...inspection(),byes}})
    await assert.rejects(inspectBridge(config(server)),{code:'LOGOUT'})
    assert.equal(server.state.commands.at(-1),'LOGOUT')
  })
}

test('a partial search cannot omit more messages than fit outside the requested range',async t=>{
  const server=await startFixture(t,{inspection:inspection({response:'* SEARCH'})})
  // Two messages, but only UID 42 would remain outside the empty returned set.
  await assert.rejects(inspectBridge(config(server,{range:{afterUid:0,throughUid:41}})),{code:'INVENTORY'})
})

for (const [floor,exists,next] of [[0,0,1],[42,2,43]]) {
  test('a no-op range at '+floor+' rechecks the generation without a reversed search',async t=>{
    const examine=({line,tag})=>{
      line('* '+exists+' EXISTS')
      line('* OK [UIDNEXT '+next+'] next')
      line('* OK [UIDVALIDITY 101] stable')
      line(tag+' OK [READ-ONLY] examined')
    }
    const server=await startFixture(t,{inspection:{...inspection(),examine}})
    const range={afterUid:floor,throughUid:floor}
    const result=await inspectBridge(config(server,{range}))
    assert.deepEqual(result.inventory,{...range,uids:[],generationAfter:'101'})
    assert.deepEqual(server.state.commands,['STARTTLS','CAPABILITY','LOGIN [redacted]',
      'EXAMINE "Review"','EXAMINE "Review"','LOGOUT'])
  })
}

test('Gluon search with an expunge warning cannot certify a UID inventory',async t=>{
  const server=await startFixture(t,{inspection:{...inspection(),search({tag,line}){
    line('* SEARCH 41 42')
    line(tag+' OK [ExpungeIssued] UID SEARCH')
  }}})
  await assert.rejects(inspectBridge(config(server,{range})),{code:'INVENTORY'})
})

test('plan one finite search after read-only selection with Gluon-style responses',async t=>{
  const server=await startFixture(t,{inspection:{...inspection(),examine({line,tag}){
    line('* FLAGS (\\Seen \\Flagged)')
    line('* 2 EXISTS')
    line('* 0 RECENT')
    line('* OK [PERMANENTFLAGS (\\Seen \\Flagged)]')
    line('* OK [UIDNEXT 43]')
    line('* OK [UIDVALIDITY 100]')
    line('* OK [UNSEEN 1]')
    line(tag+' OK [READ-ONLY] EXAMINE')
  }}})
  const requests=[]
  const planRange=(generation,upperUid)=>{
    requests.push({generation,upperUid})
    return {afterUid:0,throughUid:upperUid}
  }
  const result=await inspectBridge(config(server,{planRange}))
  assert.deepEqual(requests,[{generation:'100',upperUid:42}])
  assert.deepEqual(result.inventory.uids,[41,42])
  assert.equal(server.state.logins,1)
  assert.equal(server.state.commands.filter(s=>s.startsWith('EXAMINE ')).length,2)
})

test('a planner may not override a fixed range or run without a UID ceiling',async t=>{
  const server=await startFixture(t)
  let calls=0
  const planRange=()=>{calls++;return range}
  await assert.rejects(inspectBridge(config(server,{range,planRange})),{code:'CONFIG'})
  await assert.rejects(inspectBridge(config(server,{planRange:1})),{code:'CONFIG'})
  assert.equal(server.state.peers.length,0)
  await assert.rejects(inspectBridge(config(server,{planRange})),{code:'INVENTORY'})
  assert.equal(calls,0)
  assert.equal(server.state.logins,1)
})

test('invalid or failed plans cannot trigger UID SEARCH',async t=>{
  const server=await startFixture(t,{inspection:inspection()})
  for (const planRange of [
    ()=>({afterUid:0,throughUid:43}),
    ()=>({afterUid:0,throughUid:251}),
    ()=>({afterUid:2,throughUid:1}),
    ()=>({...range,upperUid:42}),
    async()=>{throw new Error('local private error')},
  ]) {
    await assert.rejects(inspectBridge(config(server,{planRange})),{
      code:'INVENTORY',message:'Read-only Bridge inspection failed',
    })
  }
  assert.ok(!server.state.commands.some(line=>line.startsWith('UID SEARCH')))
})

test('an empty mailbox with historical UID gaps never needs SEARCH',async t=>{
  const server=await startFixture(t,{inspection:{examine({line,tag}){
    line('* 0 EXISTS')
    line('* OK [UIDNEXT 43]')
    line('* OK [UIDVALIDITY 100]')
    line(tag+' OK [READ-ONLY] EXAMINE')
  }}})
  const result=await inspectBridge(config(server,{range}))
  assert.deepEqual(result.inventory.uids,[])
  assert.ok(!server.state.commands.some(line=>line.startsWith('UID SEARCH')))
  assert.equal(server.state.commands.filter(s=>s.startsWith('EXAMINE ')).length,2)
})
