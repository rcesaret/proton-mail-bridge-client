import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {inspectBridge} from '../src/bridge-connection.mjs'
import {acknowledgeNotice, pollMonitor, readCheckpoint} from '../src/monitor.mjs'
import {endpoint, startFixture} from './support/imap-fixture.mjs'

const scope='fixture/account-a/Review'

// Only disposable fixture endpoints. Sync readiness is independent of IMAP.
function collect(server,at,synced) {
  const config={
    port:endpoint(server).port,mode:'starttls',ca:server.cert,pin:server.cert,mailbox:'Review',
    credentials:()=>({username:'fixture@example.invalid',password:'synthetic-only'}),
  }
  return async (_,plan)=>{
    if (!synced) return {scope,complete:false}
    const status=await inspectBridge(config)
    if (status.uidNext===null) throw new Error('Missing UID ceiling')
    const coverage=plan(status.generation,status.uidNext-1)
    const {afterUid,throughUid}=coverage
    const scan=await inspectBridge({...config,range:{afterUid,throughUid}})
    if (scan.generation!==status.generation || scan.uidNext<status.uidNext) {
      throw new Error('Mailbox changed between connections')
    }
    const {uids,generationAfter}=scan.inventory
    return {scope,at,coverage,generation:scan.generation,generationAfter,uids,complete:true}
  }
}

async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'bridge-monitor-wire-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const file=join(dir,'checkpoint.json')
  const searches=[]
  let now=Date.UTC(2026,0,1)
  // Each poll starts a fresh collector and server. Only the checkpoint survives.
  async function poll({uids=[],next=1,generation=100,synced=true,drift={},omit}={}) {
    let observations=0
    const server=await startFixture(t,{inspection:{
      examine({line,tag}) {
        const status=++observations===1 ? {generation,next} : {generation,next,...drift}
        line('* '+uids.length+' EXISTS')
        line('* OK [UIDVALIDITY '+status.generation+'] stable')
        if (status.next!==null) line('* OK [UIDNEXT '+status.next+'] ceiling')
        line(tag+' OK [READ-ONLY] examined')
      },
      search({request,line,tag}) {
        searches.push(request)
        const [lo,hi]=request.split(' ').at(-1).split(':').map(Number)
        line(['* SEARCH',...uids.filter(uid=>uid>=lo && uid<=hi && uid!==omit)].join(' '))
        line(tag+' OK searched')
      },
    }})
    now+=1000
    return pollMonitor(file,collect(server,new Date(now).toISOString(),synced),{scope,now,maxUids:250})
  }
  return {file,poll,searches}
}

test('resume a bounded inventory after restart and defer arrivals above its frozen ceiling',async t=>{
  const {file,poll,searches}=await fixture(t)
  const baseline=await poll()
  assert.equal(baseline.notice.status,'baseline')
  assert.equal(baseline.state.highUid,0)
  const partial=await poll({uids:[2,250,252],next:254})
  assert.equal(partial.notice.status,'collecting')
  assert.equal(partial.pending,null)
  assert.deepEqual(await readCheckpoint(file),baseline.state)
  const later={uids:[2,250,252,254],next:255}
  const resumed=await poll(later)
  assert.equal(resumed.state.highUid,253)
  assert.equal(resumed.pending.newCount,3)
  assert.deepEqual((await poll(later)).pending,resumed.pending)
  assert.equal(await acknowledgeNotice(file,resumed.pending.key,{scope}),true)
  const fresh=await poll(later)
  assert.equal(fresh.pending.newCount,1)
  assert.equal(await acknowledgeNotice(file,fresh.pending.key,{scope}),true)
  assert.equal((await poll(later)).notice.newCount,0)
  assert.deepEqual(searches,['UID SEARCH UID 1:250','UID SEARCH UID 251:253','UID SEARCH UID 254:254'])
})

test('generation drift, missing or regressed ceilings and impossible partial results preserve the baseline',async t=>{
  const {file,poll}=await fixture(t)
  const baseline=await poll({uids:[1],next:2})
  for (const change of [{drift:{generation:101}},{next:null},{next:301,drift:{next:300}},{omit:2}]) {
    const outcome=await poll({uids:[1,2,3],next:4,...change})
    assert.equal(outcome.notice.status,'stale')
    assert.equal(outcome.pending,null)
    assert.deepEqual(await readCheckpoint(file),baseline.state)
  }
  const reset=await poll({generation:101,uids:[1,2],next:3})
  assert.equal(reset.notice.status,'reset')
  assert.equal(reset.pending,null)
})

test('defer the baseline during sync because historical backfill can acquire new UIDs',async t=>{
  const {file,poll,searches}=await fixture(t)
  assert.equal((await poll({synced:false,uids:[1],next:2})).notice.status,'stale')
  assert.equal(await readCheckpoint(file),null)
  const synced=await poll({uids:[1,2,3],next:4})
  assert.equal(synced.notice.status,'baseline')
  assert.equal(synced.pending,null)
  assert.deepEqual(searches,['UID SEARCH UID 1:3'])
})
