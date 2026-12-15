import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Readable, Writable} from 'node:stream'
import {fixture, message} from '../src/mailbox.mjs'
import {createSession} from '../src/session.mjs'
import {receiptFor} from '../src/review.mjs'
import {serve} from '../src/protocol.mjs'

function lab(t, rows, options={}) {
  const box=fixture(rows)
  const s=createSession({box,profile:'lab',index:true,...options})
  t.after(()=>s.close())
  return {box,s}
}
function approve(s,kind,handles,value) {
  const {id}=s.call('mail_propose_change',{kind,handles,value})
  return s.decide(id,{digest:s.review(id).digest,decision:'approve'})
}

test('status separates a simulated connection, authorization and live capability', t=>{
  const {box,s}=lab(t)
  const status=()=>s.call('mail_status')
  const h=s.call('mail_list').rows[0].handle
  assert.ok(status().lastSuccessfulScan)
  assert.deepEqual(status().capabilities,{metadata:true,ownerChannel:false,selectedReads:false,
    review:false,monitor:'session-only',liveMail:false,delivery:false})
  s.select([h])
  assert.equal(status().capabilities.selectedReads,true)
  assert.throws(()=>s.select(['missing']))
  assert.equal(status().capabilities.selectedReads,false)
  assert.throws(()=>s.call('mail_read_text',{handle:h}))
  box.generation='0'
  assert.equal(status().ready,false)
  assert.equal(status().lastSuccessfulScan,null)
  box.generation='100'
  assert.throws(()=>s.select([h]))
  assert.equal(status().lastSuccessfulScan,null)
})

test('elapsed deadline revokes a cursor, text selection and undo when wall time freezes',async t=>{
  const {s}=lab(t,undefined,{now:()=>1_800_000_000_000})
  let tick=performance.now()
  t.mock.method(performance,'now',()=>tick)
  const h=s.call('mail_list').rows[0].handle
  const r=await approve(s,'label',[h],'Review')
  const {rows,cursor}=s.call('mail_list',{limit:1})
  s.select([rows[0].handle])
  tick+=600001
  assert.throws(()=>s.call('mail_list',{cursor}))
  assert.throws(()=>s.call('mail_extract',{handle:rows[0].handle}))
  assert.throws(()=>s.undo(r.human.result.undoToken))
})

test('organization filters agent labels, preserves owner view and detects other changes', async t=>{
  const {box,s}=lab(t,[message(1,{labels:['Private topic','Review']})])
  const h=s.call('mail_list').rows[0].handle
  const p=s.call('mail_propose_change',{kind:'flag',handles:[h],value:'read'})
  assert.deepEqual(p.targets[0].labels,['Review'])
  const owner=s.review(p.id)
  assert.deepEqual(owner.targets[0].labels,['Private topic','Review'])
  box.rows[0].labels.pop()
  const r=await s.decide(p.id,{decision:'approve',digest:owner.digest})
  assert.equal(r.tool.status,'stale')
  assert.equal(box.rows[0].unread,true)
})

test('history checks off-page membership, Unicode matching and expiry of a snapshot', t=>{
  const {box,s}=lab(t,[message(1,{subject:'México'}),message(2,{subject:'México'})])
  const page=s.call('mail_list',{subjectContains:'Me\u0301xico'})
  const query=()=>s.call('mail_history',{query:'Me\u0301xico',limit:1})
  assert.equal(query().lastListedScan,page.asOf)
  assert.equal(query().totalMatches,2)
  box.rows[0].folder='Archive'
  assert.throws(query)
  box.revision++
  assert.equal(query().totalMatches,0)
  assert.equal(s.call('mail_list',{subjectContains:'📨'.repeat(65)}).returned,0)
  assert.throws(()=>s.call('mail_list',{subjectContains:'📨'.repeat(129)}))
})

test('moves use unique destination identities and undo refuses an occupied original UID',async t=>{
  const {box,s}=lab(t,[message(1),message(2),message(1,{folder:'Archive'})])
  const move=async()=>approve(s,'move',s.call('mail_list').rows.map(h=>h.handle),'Archive')
  const r=await move()
  assert.equal(r.tool.status,'applied')
  assert.deepEqual(box.rows.map(r=>r.uid).sort(),[1,2,3])
  assert.equal(s.undo(r.human.result.undoToken).restored,2)
  assert.deepEqual(box.selected().map(r=>r.uid),[1,2])
  const again=await move()
  assert.deepEqual(box.rows.map(r=>r.uid).sort(),[1,4,5])
  box.rows.push(message(1))
  assert.throws(()=>s.undo(again.human.result.undoToken))
  assert.equal(box.selected().length,1)
})

test('destination UID exhaustion denies the complete batch without mutation',async t=>{
  const {box,s}=lab(t,[message(2),message(3),message(0xfffffffe,{folder:'Archive'})])
  const move=await approve(s,'move',s.call('mail_list').rows.map(h=>h.handle),'Archive')
  assert.equal(move.tool.status,'stale')
  assert.equal(box.selected().length,2)
  assert.equal(box.revision,0)
})

test('wire recovery hints are actionable and reveal no raw input or handle state',async t=>{
  const {s}=lab(t)
  const requests=[
    ['initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'test',version:'0'}}],
    ['notifications/initialized',{}],
    ...[['mail_read_text',{handle:'PRIVATE_ID'}],['mail_read_text',{handle:'other'}],
      ['mail_list',{since:'2026-02-29T00:00:00Z'}],['mail_list',{cursor:'PRIVATE_CURSOR'}],
      ['mail_analyze',{currentStart:'2026-02-29'}],['mail_status',{}]]
      .map(([name,args])=>['tools/call',{name,arguments:args}])
  ].map(([method,params],i)=>JSON.stringify({jsonrpc:'2.0',method,params,...(i===1?{}:{id:i})})+'\n')
  let wire=''
  const output=new Writable({write(chunk,_,done){wire+=chunk;done()}})
  await serve({input:Readable.from(requests.map(x=>Buffer.from(x))),output,session:s})
  assert.doesNotMatch(wire,/PRIVATE|2026-02-29/)
  const results=wire.trim().split('\n').map(l=>JSON.parse(l).result)
  const texts=results.slice(1,6).map(r=>r.content[0].text)
  assert.equal(texts[0],texts[1])
  assert.match(texts[0],/owner selection/)
  assert.match(texts[2],/UTC/)
  assert.match(texts[3],/cursor/)
  assert.match(texts[4],/calendar/)
  assert.equal(results.at(-1).structuredContent.metadataRemaining,500)
})

test('a delayed handoff revalidates the exact reply and active session',async t=>{
  for(const reason of ['close','offline','revision','flag','valid']){
    const {s,box}=lab(t,[message(1)])
    const target=s.call('mail_list').rows[0]
    const {id}=s.call('mail_propose_message',{kind:'send',to:[target.from],cc:[],bcc:[],
      subject:'Re: test',body:'Received',replyToHandle:target.handle})
    let reached=false
    const result=s.decide(id,{decision:'approve',digest:s.review(id).digest},async (_,proof)=>{
      reached=true
      await new Promise(resolve=>setImmediate(resolve))
      return receiptFor(proof,proof.active()?'accepted':'stale')
    })
    assert.ok(reached)
    if(reason==='close') s.close()
    if(reason==='offline'){box.up=false;s.call('mail_status');box.up=true}
    if(reason==='revision') box.revision++
    if(reason==='flag') box.rows[0].unread=false
    assert.equal((await result).tool.status,reason==='valid'?'applied':'stale',reason)
    assert.equal(box.outbox.length,Number(reason==='valid'))
  }
})

test('scope invalidation evicts pending reviews and old undo tokens',async t=>{
  const {s,box}=lab(t,[message(1)])
  const messageProposal=()=>s.call('mail_propose_message',{kind:'draft',to:['test@example.org'],
    cc:[],bcc:[],body:'Synthetic',subject:'test'})
  for(let i=0;i<32;i++) messageProposal()
  assert.throws(messageProposal)
  box.revision++
  assert.equal(messageProposal().status,'pending')
  const h=s.call('mail_list').rows[0].handle
  const r=await approve(s,'label',[h],'Review')
  box.up=false
  s.call('mail_status')
  box.up=true
  assert.throws(()=>s.undo(r.human.result.undoToken))
  assert.deepEqual(box.rows[0].labels,['Review'])
})

test('lost history membership revokes grants and permits a fresh scope',t=>{
  const {s,box}=lab(t,[message(1),message(2)])
  const h=s.call('mail_list').rows[1].handle
  s.select([h])
  box.rows[0].folder='Archive'
  const query=()=>s.call('mail_history',{query:'Update',limit:1})
  assert.throws(query)
  assert.equal(s.call('mail_status').capabilities.selectedReads,false)
  box.rows[0].folder='Review'
  assert.throws(()=>s.call('mail_read_text',{handle:h}))
  s.call('mail_list')
  assert.equal(query().totalMatches,2)
})

test('a selected text cannot cross a generation change or disconnect during retrieval',t=>{
  for(const op of ['mail_read_text','mail_extract']) for(const fault of ['offline','generation','replace']){
    const {s,box}=lab(t,[message(1)])
    const handle=s.call('mail_list').rows[0].handle
    s.select([handle])
    box.peek=()=>{
      if(fault==='offline') box.up=false
      if(fault==='generation') box.generation='321'
      if(fault==='replace') box.rows[0]=message(1,{subject:'Unexpected replacement'})
      return {text:'Unexpected content',truncated:false}
    }
    assert.throws(()=>s.call(op,{handle}))
    box.up=true
    assert.equal(s.call('mail_status').bodyReadsRemaining,4)
    assert.throws(()=>s.call(op,{handle}))
  }
})
