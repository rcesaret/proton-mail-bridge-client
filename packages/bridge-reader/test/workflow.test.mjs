import test from 'node:test'
import assert from 'node:assert/strict'
import {createSession} from '../src/session.mjs'
import {fixture} from '../src/mailbox.mjs'
import {runReviewDemo} from '../scripts/review.mjs'

function lab(t, options={}) {
  let ms=Date.parse('2026-01-30T12:00:00Z')
  const box=fixture()
  const session=createSession({profile:'lab',now:()=>ms,box,...options})
  t.after(()=>session.close())
  return {box,session,advance:delta=>{ ms+=delta }}
}

test('index expiry stops retention and leaves direct header access available', t=>{
  const {session,advance}=lab(t,{index:true})
  session.call('mail_list')
  assert.equal(session.call('mail_history',{query:'agenda'}).totalMatches,2)
  advance(600_001)
  assert.equal(session.call('mail_status').index,false)
  assert.throws(()=>session.call('mail_history',{query:'agenda'}))
  assert.equal(session.call('mail_list').rows.length,6)
})

test('invalid dates never silently improve coverage', t=>{
  const {box,session}=lab(t)
  for(const value of ['2026-02-30T00:00:00Z','not-a-date']) {
    box.rows[0].receivedAt=value
    assert.throws(()=>session.call('mail_count'))
    assert.throws(()=>session.call('mail_analyze',{subjectContains:'Other'}))
  }
})

test('same session demo really applies and reverses each simulated action', async t=>{
  for(const choice of ['1','2','3','4','5']){
    const {box,session}=lab(t)
    const original=structuredClone(box.rows)
    const result=[]
    await runReviewDemo({
      session, write:v=>result.push(v),
      ask:async prompt=>{
        if(prompt.includes('Choice')) return choice
        if(prompt.includes('Decision')) return prompt.match(/approve [0-9a-f]{12}/)[0]
        if(choice==='3') assert.deepEqual(box.rows[0].labels,['Review'])
        if(choice==='4') assert.equal(box.rows[0].folder,'Archive')
        if(choice==='5') assert.equal(box.rows[0].unread,false)
        return 'undo'
      },
    })
    assert.match(result.join(' '),/applied/)
    assert.deepEqual(box.rows,original)
    assert.equal(box.drafts.length,Number(choice==='1'))
    assert.equal(box.outbox.length,Number(choice==='2'))
  }
})

test('agent-facing paths cannot approve or alter an exact proposal', async t=>{
  const {session,box}=lab(t)
  const message={kind:'send',to:['contact@example.org'],cc:[],bcc:[],subject:'Notice',body:'Text'}
  assert.throws(()=>session.call('mail_propose_message',{...message,to:['recipient@outside.invalid']}))
  assert.throws(()=>session.call('mail_propose_message',{...message,confirmed:true}))
  const {id}=session.call('mail_propose_message',message)
  assert.throws(()=>session.call('mail_approve',{id}))
  const review=session.review(id)
  message.body='another document'
  assert.equal(review.action.body,'Text')
  const result=await session.decide(id,{decision:'reject',digest:review.digest})
  assert.equal(result.tool.status,'rejected')
  assert.equal(box.outbox.length,0)
})

test('batch preflight cannot partially mutate a changed mailbox', async t=>{
  const {session,box}=lab(t)
  const handles=session.call('mail_list').rows.slice(0,2).map(r=>r.handle)
  const {id}=session.call('mail_propose_change',{kind:'move',handles,value:'Archive'})
  const {digest}=session.review(id)
  box.rows[1].folder='Changed'
  const result=await session.decide(id,{decision:'approve',digest})
  assert.equal(result.tool.status,'uncertain')
  assert.equal(box.rows[0].folder,'Review')
})

test('monitor remains count-only and observes already-read mail on resume', t=>{
  const {box,session,advance}=lab(t)
  const poll=()=>{advance(1000);return session.call('mail_monitor')}
  assert.equal(poll().status,'baseline')
  box.up=false
  assert.equal(poll().status,'stale')
  box.up=true
  box.rows.push({...box.rows[0],subject:'No subject disclosure',unread:false,uid:100})
  const event=poll()
  assert.equal(event.newCount,1)
  assert.doesNotMatch(JSON.stringify(event),/subject|@/)
  assert.equal(poll().newCount,0)
  box.generation='101'
  assert.equal(poll().status,'reset')
})
