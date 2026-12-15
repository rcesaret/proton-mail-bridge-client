import test from 'node:test'
import assert from 'node:assert/strict'
import {createSession} from '../src/session.mjs'
import {fixture,message} from '../src/mailbox.mjs'

const synth = n => Array.from({length:n},(_,i)=>message(i+1))
function open(t,rows,options={}){
  const box=fixture(rows)
  const session=createSession({box,profile:'lab',...options})
  t.after(()=>session.close())
  return {box,call:session.call}
}

test('report the record debit for this call and the live balance on cached pages',t=>{
  const {call}=open(t,synth(6))
  function verify(name,args,charged,balance){
    const result=call(name,args)
    assert.equal(result.metadataChargedThisCall,charged)
    assert.equal(result.metadataRemaining,balance)
    assert.equal(call('mail_status').metadataRemaining,balance)
    return result
  }
  assert.throws(()=>call('mail_list',{since:'2026-02-29T00:00:00Z'}))
  assert.equal(call('mail_status').metadataRemaining,500)
  verify('mail_count',{},6,494)
  const first=verify('mail_list',{limit:2},6,488)
  // Inspect another query while a page token is outstanding. Even a miss costs inspections.
  assert.equal(verify('mail_count',{subjectContains:'no match'},6,482).total,0)
  const second=verify('mail_list',{cursor:first.cursor},0,482)
  assert.equal(second.bytesCharged,first.bytesCharged)
  assert.equal(verify('mail_list',{cursor:second.cursor},0,482).cursor,null)
})

test('each continuation reports only new inspections alongside cumulative coverage',t=>{
  for(const mode of ['mail_list','mail_count','mail_analyze']){
    const {call}=open(t,synth(251))
    const a=call(mode,{subjectContains:'no match'})
    const b=call(mode,{continuation:a.continuation})
    assert.deepEqual([a.metadataChargedThisCall,a.metadataRemaining,a.examined],[250,250,250])
    assert.deepEqual([b.metadataChargedThisCall,b.metadataRemaining,b.examined],[1,249,251])
  }
})

test('resume the 251st match with original filters, even if no earlier match was buffered',t=>{
  const rows=synth(251)
  rows[0].receivedAt='2026-12-01T00:00:00Z'
  for (const mode of ['mail_list','mail_count','mail_analyze']) {
    const {call}=open(t,rows)
    const {continuation,cursor,moreRanges,complete,examined}=call(mode,{since:'2026-11-01T00:00:00Z'})
    assert.deepEqual([typeof continuation,moreRanges,complete,examined],['string',true,false,250])
    if (mode==='mail_list') assert.equal(cursor,null)
    assert.throws(()=>call(mode,{continuation,from:'override'}))
    assert.throws(()=>call('mail_list',{cursor:continuation}))
    for (const different of ['mail_count','mail_analyze','mail_list']) {
      if(different!==mode) assert.throws(()=>call(different,{continuation}))
    }
    const result=call(mode,{continuation})
    assert.equal(mode==='mail_list'?result.rows[0].subject:result.total,mode==='mail_list'?'Update 1':1)
    assert.deepEqual([result.continuation,result.complete,result.examined,result.segmentExamined,
      result.matchesObserved,result.moreRanges],[null,true,251,1,1,false])
    assert.equal(call('mail_status').metadataRemaining,249)
    assert.throws(()=>call(mode,{continuation}))
    assert.doesNotMatch(JSON.stringify(result), /"uid"|"signature"|"upper"|"next"/i)
  }
})

test('sparse scans cross certified empty ranges without charging for imaginary messages',t=>{
  const {call}=open(t,[message(1),message(9000),message(0xffff_ffff)])
  const a=call('mail_count')
  assert.deepEqual([a.total,a.limitReason,a.complete],[1,'intervals',false])
  const b=call('mail_count',{continuation:a.continuation})
  assert.deepEqual([b.total,b.limitReason,b.complete],[2,'intervals',false])
  const c=call('mail_count',{continuation:b.continuation})
  assert.deepEqual([c.total,c.examined,c.segment,c.complete],[3,3,3,true])
  const isolated=open(t,[message(9000),message(0xffff_ffff)])
  const partial=isolated.call('mail_count')
  const tail=isolated.call('mail_count',{continuation:partial.continuation})
  assert.deepEqual([tail.total,tail.complete,tail.moreRanges],[2,true,false])
})

test('continuations expire with the session scope, revision, snapshot and original lifetime',t=>{
  for(const change of ['generation','revision','expunge','insert','source','clock']){
    let ms=Date.UTC(2026,1,1)
    const rows=synth(251)
    const {call,box}=open(t,rows,{now:()=>ms})
    const {continuation}=call('mail_count')
    const other=open(t,rows)
    assert.throws(()=>other.call('mail_count',{continuation}))
    if(change==='generation') box.generation='101'
    if(change==='revision') box.revision++
    if(change==='expunge') rows.splice(1,1)
    if(change==='insert') rows.push(message(252))
    if(change==='source') box.complete=false
    if(change==='clock') ms+=600000
    assert.throws(()=>call('mail_count',{continuation}),change)
  }
})

test('pages drain before continuation, preserve order labels, and drain even after budget exhaustion',t=>{
  const rows=synth(501)
  rows[1].receivedAt='2026-12-01T00:00:00Z'
  const {call}=open(t,rows)
  const output=[]
  let page=call('mail_list',{limit:25})
  for(let segment=1;segment<=2;segment++){
    const before=call('mail_status').metadataRemaining
    assert.equal(before,segment===1?250:0)
    for(let n=1;n<=10;n++){
      assert.equal(page.segment,segment)
      assert.equal(page.ordering,'received-descending-within-segment')
      assert.equal(page.rows.length,25)
      output.push(...page.rows)
      if(n===10) break
      assert.equal(page.continuation,null)
      assert.equal(page.hasMore,true)
      assert.throws(()=>call('mail_list',{continuation:page.cursor}))
      page=call('mail_list',{cursor:page.cursor})
    }
    assert.equal(page.cursor,null)
    assert.equal(call('mail_status').metadataRemaining,before)
    assert.equal(page.moreRanges,true)
    if(segment===1) page=call('mail_list',{continuation:page.continuation})
  }
  assert.equal(output[250].subject,'Update 2')
  assert.equal(new Set(output.map(r=>r.handle)).size,500)
  assert.deepEqual([page.hasMore,page.budgetExhausted,page.continuation,page.complete],[false,true,null,false])
  assert.throws(()=>call('mail_list'))
})

test('aggregates are cumulative over the frozen observation and keep original window and omissions',t=>{
  let ms=Date.UTC(2026,1,1)
  const rows=synth(251)
  rows[250].subject='x'.repeat(1025)
  const {call}=open(t,rows,{now:()=>ms})
  const first=call('mail_analyze',{currentStart:'2026-01-10',days:3})
  ms+=60000
  const last=call('mail_analyze',{continuation:first.continuation})
  assert.equal(first.total,249)
  assert.equal(last.total,250)
  assert.equal(last.asOf,first.asOf)
  assert.equal(last.comparison.days,3)
  assert.equal(last.comparison.current.start,'2026-01-10')
  assert.equal(last.comparison.trend,null)
  assert.deepEqual([last.omitted,last.limitReason,last.complete],[1,'unsupported-header',false])
})

test('failed projections debit every inspection including the throwing record',t=>{
  const rows=synth(250)
  let reads=0
  for(const row of rows) Object.defineProperty(row,'subject',{get(){
    reads++
    if (row.uid===1) throw new Error('projection unavailable')
    return 'ok'
  }})
  const {call}=open(t,rows)
  for(let i=0;i<3;i++) assert.throws(()=>call('mail_list',{subjectContains:'ok'}))
  assert.equal(reads,500)
  assert.equal(call('mail_status').metadataRemaining,0)
  assert.equal(call('mail_status').lastSuccessfulScan,null)
})

test('byte caps retain exact cost and resume the crossing row with no duplicate output',t=>{
  const rows=synth(250)
  for(const row of rows) row.subject='界'.repeat(1024)
  const {call}=open(t,rows)
  let page=call('mail_list',{limit:25})
  const seen=[]
  const projected=rows.slice().reverse().slice(0,page.examined)
    .map(({uid,receivedAt,unread,from,subject,size})=>Buffer.byteLength(JSON.stringify({uid,receivedAt,unread,from,subject,size})))
  assert.equal(page.bytesExamined,projected.reduce((a,b)=>a+b,0))
  assert.equal(page.bytesRetained,page.bytesExamined-projected.at(-1))
  assert.equal(page.bytesCharged,262144)
  for(;;){
    seen.push(...page.rows.map(r=>r.handle))
    if(page.cursor) page=call('mail_list',{cursor:page.cursor})
    else if(page.continuation) page=call('mail_list',{continuation:page.continuation})
    else break
  }
  assert.equal(seen.length,250)
  assert.equal(new Set(seen).size,250)
  assert.equal(page.complete,true)
  assert.equal(page.examined,250+page.segment-1)
  assert.equal(call('mail_status').metadataRemaining,500-page.examined)
})

test('batched page validation bounds scope passes and rejects stale identities at publication',t=>{
  const {call,box}=open(t,synth(10000))
  let passes=0
  const select=box.selected.bind(box)
  box.selected=()=>{passes++;return select()}
  let page=call('mail_list',{limit:25})
  const output=page.rows.slice()
  while(page.cursor){
    page=call('mail_list',{cursor:page.cursor})
    output.push(...page.rows)
  }
  assert.equal(output.length,250)
  assert.equal(passes,11)
  for(const change of ['expunge','duplicate','revision','generation','expiry','source']){
    let ms=Date.UTC(2026,0,1)
    const {call,box}=open(t,synth(2),{now:()=>ms})
    const {cursor}=call('mail_list',{limit:1})
    if(change==='expunge') box.rows.shift()
    if(change==='duplicate') box.rows.push(message(1))
    const original=box.selected
    box.selected=()=>{
      if(change==='revision') box.revision++
      if(change==='generation') box.generation='101'
      if(change==='expiry') ms+=600000
      if(change==='source') box.complete=false
      return original()
    }
    assert.throws(()=>call('mail_list',{cursor}),change)
  }
})
