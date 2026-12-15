import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {createSession} from '../src/session.mjs'
import {fixture} from '../src/mailbox.mjs'

function setup(t){
  const box=fixture()
  const s=createSession({profile:'lab',box})
  t.after(()=>s.close())
  const {rows}=s.call('mail_list')
  const ids=rows.map(row=>row.handle)
  return {box,s,ids}
}

test('scripted two-process MCP handoff includes recipient denial, review and restart hold',()=>{
  const script=fileURLToPath(new URL('../scripts/scenario.mjs',import.meta.url))
  const text=execFileSync(process.execPath,[script],{encoding:'utf8',timeout:20000})
  assert.match(text,/Lost acknowledgment held across worker restart/)
  assert.match(text,/"drafts":1,"accepted":1,"labelled":1/)
  assert.doesNotMatch(text,/OUT_OF_SCOPE|NEVER_RETURN/)
})

test('only exact handles are selected, and extraction consumes a read grant', t=>{
  const {s,ids,box}=setup(t)
  assert.throws(()=>s.select(ids))
  s.select([ids[0]])
  assert.throws(()=>s.call('mail_extract',{handle:ids[1]}))
  assert.throws(()=>s.call('mail_read_text',{handle:ids[1],approved:true}))
  assert.equal(box.trace.includes('structure'),false)
  const {deadlines}=s.call('mail_extract',{handle:ids[0]})
  assert.ok(deadlines.some(d=>d.deadlineQualifier==='explicit'))
  assert.throws(()=>s.call('mail_read_text',{handle:ids[0]}))
  s.select([ids[0]])
  box.generation='1234'
  assert.throws(()=>s.call('mail_extract',{handle:ids[0]}))
})

test('preconditions protect review and undo from conflicting state',async t=>{
  const {s,ids,box}=setup(t)
  const change={kind:'label',value:'Review',handles:[ids[0]]}
  const p=s.call('mail_propose_change',change)
  box.rows[0].unread=false
  assert.throws(()=>s.review(p.id))
  const q=s.call('mail_propose_change',change)
  const {digest}=s.review(q.id)
  const result=await s.decide(q.id,{digest,decision:'approve'})
  box.rows[0].labels.push('New')
  assert.throws(()=>s.undo(result.human.result.undoToken))
  assert.deepEqual(box.rows[0].labels,['Review','New'])
  const same=s.call('mail_propose_change',{...change,handles:[s.call('mail_list').rows[0].handle]})
  const repeated=await s.decide(same.id,{digest:s.review(same.id).digest,decision:'approve'})
  assert.equal(repeated.human.result.changed,0)
})

test('a changed reply target blocks the action before the delivery callback',async t=>{
  const {s,box,ids}=setup(t)
  const msg={kind:'send',to:[box.rows[0].from],cc:[],bcc:[],subject:'Re',body:'Text',replyToHandle:ids[0]}
  const {id}=s.call('mail_propose_message',msg)
  const {digest}=s.review(id)
  box.rows[0].from='different@example.com'
  let attempted=false
  const result=await s.decide(id,{digest,decision:'approve'},()=>{attempted=true})
  assert.equal(attempted,false)
  assert.equal(result.tool.status,'uncertain')
  assert.equal(box.outbox.length,0)
})

test('coverage separates missing history from verified empty results',t=>{
  const {s,box}=setup(t)
  assert.equal(s.call('mail_count',{unread:false}).total,2)
  const noMail={subjectContains:'missing'}
  assert.equal(s.call('mail_count',noMail).complete,true)
  box.complete=false
  const gap=s.call('mail_count',noMail)
  assert.equal(gap.complete,false)
  assert.equal(gap.limitReason,'source-incomplete')
  const interval=s.call('mail_analyze',{currentStart:'2026-01-12',days:7})
  assert.equal(interval.comparison.trend,null)
  assert.throws(()=>s.call('mail_analyze',{currentStart:'2026-01-12',since:'2026-01-13T00:00:00Z'}))
})
