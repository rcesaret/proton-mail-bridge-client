import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {runOwnerCheck} from '../scripts/owner-counts.mjs'
import {startFixture} from './support/imap-fixture.mjs'

const pilot={mailbox:'Folders/Trial',username:'fixture@example.invalid',password:'synthetic-only'}

if(process.platform==='win32')test('Windows checks both socket owners, process path, signer and continuity',()=>{
  const ps=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const path=fileURLToPath(new URL('./support/owner-guard.ps1',import.meta.url))
  const run=spawnSync(ps,['-NoProfile','-NonInteractive','-File',path],{encoding:'utf8',timeout:30000,windowsHide:true})
  assert.ifError(run.error)
  assert.equal(run.status,0,run.stderr)
  assert.equal(run.stdout.trim(),'Owner guards passed')
})

test('the Windows launcher checks this worker and this connection adapter',()=>{
  function read(path){return readFileSync(new URL(path,import.meta.url),'utf8').replaceAll('\r\n','\n')}
  const ps=read('../scripts/Check-Bridge.ps1')
  for(const path of ['../scripts/owner-counts.mjs','../src/bridge-connection.mjs']){
    const expected=createHash('sha256').update(read(path)).digest('hex')
    assert.ok(ps.split('\n').some(line=>line.trim().startsWith('Assert-ReaderSource ') && line.includes(expected)))
  }
})
async function check(t,answers,options={}){
  const {inspection={},...rest}=options
  const server=await startFixture(t,{...rest,inspection:{mailbox:pilot.mailbox,countsOnly:true,...inspection}})
  const trace=[]
  let reads=0
  const ok=await runOwnerCheck({port:server.port,
    read:async()=>answers[reads++],write:msg=>trace.push(msg)})
  if(trace[0]?.startsWith('PEER ')){
    assert.match(trace[0],/^PEER [1-9]\d{0,4}$/)
    trace[0]='PEER'
  }
  assert.doesNotMatch(JSON.stringify(trace),/Trial|example|synthetic|CANARY|CERTIFICATE|UID/i)
  return {ok,trace,reads,...server.state}
}

test('owner sees only aggregates after independent approval, one login and matching STATUS replies',async t=>{
  const r=await check(t,['VERIFIED',JSON.stringify(pilot)])
  assert.equal(r.ok,true)
  assert.deepEqual(r.trace,['PEER','READY','COUNTS 2 1'])
  assert.equal(r.reads,2)
  assert.equal(r.authAttempts,1)
  assert.equal(r.peers.length,2)
  const status='STATUS "Folders/Trial" (MESSAGES UNSEEN UIDNEXT UIDVALIDITY)'
  assert.deepEqual(r.commands,['STARTTLS','STARTTLS','CAPABILITY','LOGIN [redacted]',
    'CAPABILITY',status,'EXAMINE "Folders/Trial"','UNSELECT',status,'LOGOUT'])
})

test('a preflight or a denial cannot log in or consume subsequent input',async t=>{
  for(const [answers,trace,ok] of [
    [['VERIFIED','STOP'],['PEER','READY','STOPPED'],true],
    [['no'],['PEER','STOP OWNER'],false],
    [[JSON.stringify(pilot)],['PEER','STOP OWNER'],false],
  ]){
    const r=await check(t,[...answers,JSON.stringify(pilot)])
    assert.equal(r.ok,ok)
    assert.equal(r.reads,answers.length)
    assert.equal(r.authAttempts,0)
    assert.deepEqual(r.commands,['STARTTLS'])
    assert.deepEqual(r.trace,trace)
  }
})

test('bad candidate or missing STARTTLS never reaches the owner or login',async t=>{
  for(const options of [{wrongName:true},{mode:'missing'},{mode:'refused'}]){
    const r=await check(t,['VERIFIED',JSON.stringify(pilot)],options)
    assert.deepEqual(r.trace,['STOP PROBE'])
    assert.equal(r.reads,0)
    assert.equal(r.authAttempts,0)
  }
})

test('only the literal folder and masked login fields are accepted',async t=>{
  for(const update of [{mode:'implicit'},{host:'elsewhere'},{range:{}},{mailbox:'*'},
    {mailbox:'Review\r\nX FETCH'},{password:'\n'},{username:null},{pin:'ignored'}]){
    const r=await check(t,['VERIFIED',JSON.stringify({...pilot,...update})])
    assert.equal(r.ok,false)
    assert.equal(r.authAttempts,0)
    assert.match(r.trace.at(-1),/^STOP (CONFIG|INPUT|CREDENTIALS)$/)
  }
})

test('a rejected login, unstable count, or missing clean logout yields no result or retry',async t=>{
  for(const [credentials,inspection,reason] of [
    [{password:'CANARY'},{},'LOGIN'],
    [{},{status({line,tag,recheck}){
      line('* STATUS "Folders/Trial" (MESSAGES 2 UNSEEN '+(recheck?0:1)+' UIDNEXT 43 UIDVALIDITY 100)')
      line(tag+' OK STATUS')
    }},'RECHECK'],
    [{},{byes:0},'LOGOUT'],
  ]){
    const r=await check(t,['VERIFIED',JSON.stringify({...pilot,...credentials})],{inspection})
    assert.equal(r.ok,false)
    assert.deepEqual(r.trace,['PEER','READY','STOP '+reason])
    assert.equal(r.authAttempts,1)
  }
})

test('the private worker refuses a bare invocation and command line options',()=>{
  const path=fileURLToPath(new URL('../scripts/owner-counts.mjs',import.meta.url))
  for(const args of [[],['--owner-pipe','--host']]){
    const result=spawnSync(process.execPath,[path,...args],{input:'',encoding:'utf8',timeout:5000})
    assert.equal(result.status,2)
    assert.equal(result.stdout+result.stderr,'')
  }
})
