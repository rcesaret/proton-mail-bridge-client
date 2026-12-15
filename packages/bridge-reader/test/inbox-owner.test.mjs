import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtempSync,readFileSync,existsSync,rmSync,writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {startFixture} from './support/imap-fixture.mjs'
import {openCounts,ownerSession} from '../scripts/inbox-owner.mjs'
import {readCounts,createLiveSession} from '../scripts/live-counts.mjs'

function folder(t){
  const directory=mkdtempSync(join(tmpdir(),'owner-fixture-'))
  t.after(()=>rmSync(directory,{recursive:true,force:true,maxRetries:4}))
  const file=join(directory,'session.v1')
  return {directory,file,descriptor:()=>JSON.parse(readFileSync(file,'utf8'))}
}
const collect=async()=>({exists:6,unread:3,readOnly:true})

test('live worker and vault source match the reviewed launcher',()=>{
  const read=path=>readFileSync(new URL('../scripts/'+path,import.meta.url),'utf8').replaceAll('\r\n','\n')
  const script=read('Check-Bridge.ps1')
  for(const name of ['OwnerStore.ps1','inbox-owner.mjs']){
    const sha=createHash('sha256').update(read(name)).digest('hex')
    assert.ok(script.split('\n').some(line=>line.trim().startsWith('Assert-ReaderSource ') && line.includes(sha)))
  }
})

test('agent reads are separate read-only logins after validation and explicit enable',async t=>{
  const {directory,file,descriptor}=folder(t)
  const server=await startFixture(t,{inspection:{countsOnly:true,mailbox:'INBOX'}})
  const trace=[]
  const input=['VERIFIED',JSON.stringify({username:'fixture@example.invalid',password:'synthetic-only'}),'ENABLE']
  const calls=[]
  const ok=await ownerSession({port:server.port,directory,write:s=>trace.push(s),read:async()=>{
    if(input.length){
      assert(!existsSync(file))
      return input.shift()
    }
    const client=createLiveSession(descriptor)
    calls.push(await client.call('proton_inbox_counts',{}),await client.call('proton_inbox_counts',{}))
    return 'STOP'
  }})
  assert.equal(ok,true)
  assert.match(trace[0],/^PEER \d+$/)
  assert.match(trace[1],/^READY [0-9a-f]{64}$/)
  assert.deepEqual(trace.slice(2),['VALIDATED','RUNNING','ENDED CLOSED'])
  assert.deepEqual(calls.map(r=>[r.scope,r.total,r.unread,r.readOnly]),[['INBOX',2,1,true],['INBOX',2,1,true]])
  assert.equal(server.state.logins,3)
  assert.equal(server.state.commands.filter(s=>s==='EXAMINE "INBOX"').length,3)
  assert.equal(server.state.commands.filter(s=>s==='LOGOUT').length,3)
  assert.ok(!server.state.commands.some(s=>/FETCH|SEARCH|^SELECT|APPEND|STORE/.test(s)))
  assert(!existsSync(file))
})

test('persistent enrollment checks the existing login without issuing a legacy session capability',async t=>{
  const {directory,file}=folder(t)
  const server=await startFixture(t,{inspection:{countsOnly:true,mailbox:'INBOX'}})
  const trace=[]
  const input=['VERIFIED',JSON.stringify({username:'fixture@example.invalid',password:'synthetic-only'}),'FINISH']
  const ok=await ownerSession({port:server.port,directory,write:s=>trace.push(s),read:async()=>input.shift()})
  assert.equal(ok,true)
  assert.equal(server.state.logins,1)
  assert.deepEqual(trace.slice(2),['VALIDATED','FINISHED'])
  assert(!existsSync(file))
})

test('owner approval, valid login and store confirmation are all required',async t=>{
  for(const [input,n] of [
    [['NO'],0],
    [['VERIFIED',JSON.stringify({username:'fixture@example.invalid',password:'REDACTED'})],1],
    [['VERIFIED',JSON.stringify({username:'fixture@example.invalid',password:'synthetic-only'}),'CANCEL'],1]
  ]){
    const {directory,file}=folder(t)
    const server=await startFixture(t,{inspection:{countsOnly:true,mailbox:'INBOX'}})
    const out=[]
    assert.equal(await ownerSession({directory,port:server.port,read:async()=>input.shift(),write:s=>out.push(s)}),false)
    assert.equal(server.state.authAttempts,n)
    assert(!out.includes('RUNNING') && !existsSync(file))
    assert.doesNotMatch(out.join(' '),/synthetic|REDACTED|fixture|INBOX/)
  }
})

test('a wrong token spends no quota, active grant is not replaced and final use revokes it',async t=>{
  const {directory,file,descriptor}=folder(t)
  let n=0
  const handle=await openCounts({directory,limit:1,collect:async()=>{n++;return collect()}})
  t.after(()=>handle.stop())
  const auth=descriptor()
  await assert.rejects(openCounts({directory,collect}))
  await assert.rejects(readCounts({...auth,token:'a'.repeat(64)}))
  assert.equal(n,0)
  assert.equal((await readCounts(auth)).unread,3)
  assert.equal(await handle.closed,'LIMIT')
  assert.equal(n,1)
  assert(!existsSync(file))
  await assert.rejects(readCounts(auth))
})

test('expiry, cancellation and failed checks withhold results and retire the capability',async t=>{
  for(const mode of ['time','cancel','login']){
    const {directory,file,descriptor}=folder(t)
    const session=await openCounts({directory,ttl:mode==='time'?260:2000,collect:async allowed=>{
      if(mode==='login')throw Object.assign(new Error('private'),{code:'LOGIN'})
      if(mode==='cancel')session.stop()
      else await delay(340)
      assert.equal(allowed(),false)
      return collect()
    }})
    t.after(()=>session.stop())
    await assert.rejects(readCounts(descriptor()),/^Error: Inbox counts unavailable$/)
    assert.equal(await session.closed,mode==='login'?'LOGIN':mode==='time'?'EXPIRED':'CLOSED')
    assert(!existsSync(file))
  }
})

test('a stale known grant can be renewed but unrelated files stay untouched',async t=>{
  const {directory,file,descriptor}=folder(t)
  writeFileSync(file,'other')
  await assert.rejects(openCounts({directory,collect}))
  assert.equal(readFileSync(file,'utf8'),'other')
  writeFileSync(file,JSON.stringify({port:60000,token:'a'.repeat(64),expiresAt:Date.now()-1}))
  const renewed=await openCounts({directory,collect})
  t.after(()=>renewed.stop())
  assert.notEqual(descriptor().token,'a'.repeat(64))
  renewed.stop()
  assert(!existsSync(file))
})
