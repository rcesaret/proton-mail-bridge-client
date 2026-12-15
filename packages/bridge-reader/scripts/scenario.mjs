// End-to-end simulation. There is no live profile or actual mail delivery.
// Two separate MCP processes. Only their parent gets a second channel for
// exact selection and review. This demonstrates separation, not OS isolation.
import {strict as assert} from 'node:assert'
import {fork} from 'node:child_process'
import {once} from 'node:events'
import {mkdtemp,rm} from 'node:fs/promises'
import {createInterface} from 'node:readline/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

const interactive=process.argv[2]==='--interactive'
if (process.argv.length!==(interactive?3:2) || (interactive && (!process.stdin.isTTY || !process.stdout.isTTY)))
  throw new Error('Use no arguments for the scripted test or --interactive from a terminal')
const terminal=interactive?createInterface({input:process.stdin,output:process.stdout}):null
const dir=await mkdtemp(join(tmpdir(),'synthetic-mail-scenario-'))
const running=new Set()
async function connect(){
  const worker=fork(new URL('fixture-worker.mjs',import.meta.url),[dir],{
    stdio:['pipe','pipe','inherit','ipc'],execArgv:[],
    env:process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{},
  })
  const lines=createInterface({input:worker.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
  let seq=0
  const exit=once(worker,'exit')
  async function close(){
    if(!running.delete(close)) return
    worker.stdin.end()
    const [status]=await exit
    assert.equal(status,0)
  }
  running.add(close)
  async function rpc(method,params,notify=false){
    const id=notify?undefined:++seq
    worker.stdin.write(JSON.stringify({id,jsonrpc:'2.0',method,params})+'\n')
    if(notify) return
    const frame=JSON.parse((await lines.next()).value)
    assert.equal(frame.id,id)
    if(frame.error||frame.result?.isError) throw new Error('MCP refused request')
    return frame.result
  }
  async function call(name,args={}){
    const r=await rpc('tools/call',{name,arguments:args})
    assert.deepEqual(JSON.parse(r.content[0].text),r.structuredContent)
    return r.structuredContent
  }
  async function owner(op,args={}){
    const result=once(worker,'message',{signal:AbortSignal.timeout(5000)})
    worker.send({op,...args})
    const [response]=await result
    if(response.denied) throw new Error('Owner denied request')
    return response.result
  }
  await rpc('initialize',{protocolVersion:'2025-11-25',clientInfo:{name:'lab',version:'1'},capabilities:{}})
  await rpc('notifications/initialized',{},true)
  const manifest=await rpc('tools/list',{})
  assert.equal(manifest.tools.length,11)
  return {call,owner,close}
}

async function run(){
  const a=await connect(), b=await connect()
  const page=async client=>(await client.call('mail_list',{limit:2})).rows
  const first=await page(a), second=await page(b)
  const projection=rows=>rows.map(({handle,...row})=>row)
  assert.deepEqual(projection(first),projection(second))
  assert.notEqual(first[0].handle,second[0].handle)
  const handles=first.map(r=>r.handle)
  await assert.rejects(b.call('mail_read_text',{handle:handles[0]}))
  await assert.rejects(a.call('mail_extract',{handle:handles[0]}))
  await assert.rejects(a.call('mail_select',{handles}))
  if (interactive){
    console.log('Exact proposed text selections (synthetic):',JSON.stringify(first,null,2))
    if(await terminal.question('Type read to release these two texts, or Enter to stop > ')!=='read') return
  }
  await a.owner('select',{ids:handles})
  const evidence=[]
  for (const handle of handles){
    const result=await a.call('mail_extract',{handle})
    assert.ok(result.deadlines.some(d=>d.deadlineQualifier==='explicit'))
    evidence.push({handle,requests:result.actions,deadlines:result.deadlines})
    await assert.rejects(a.call('mail_read_text',{handle}))
  }
  const stats=await a.call('mail_analyze',{currentStart:'2026-01-12',days:7})
  assert.deepEqual([stats.comparison.current.total,stats.comparison.prior.total],[6,2])
  const rule=await a.call('mail_filter_preview',{from:first[1].from,subjectContains:'meeting',label:'Followup',handles})
  assert.deepEqual(rule.matches,[handles[1]])
  console.log(JSON.stringify({twoSessionsAgree:true,evidence,
    caveat:'No Sent folder coverage. Confirm whether a reply is still needed.',
    days:7,current:stats.comparison.current.total,prior:stats.comparison.prior.total,
    filter:rule.sieve,activation:rule.activation},null,2))
  const reply={to:[first[1].from],cc:[],bcc:[],subject:'Re: '+first[1].subject,
    body:'Thank you. I can attend the meeting.',replyToHandle:handles[1]}
  await assert.rejects(a.call('mail_propose_message',{...reply,kind:'send',to:['changed@example.com']}))
  async function review(name,args){
    const {id}=await a.call(name,args)
    await assert.rejects(a.call('mail_approve',{id}))
    await assert.rejects(b.owner('review',{id}))
    const view=await a.owner('review',{id})
    console.log('Exact simulated proposal',JSON.stringify(view,null,2))
    const phrase='approve '+view.digest.slice(0,12)
    const choice=interactive && await terminal.question('Type "'+phrase+'" to simulate, or Enter to decline > ')!==phrase?'reject':'approve'
    const decision={id,digest:view.digest,choice,outcome:'accepted'}
    const result=await a.owner('decide',decision)
    assert.equal(result.status,choice==='approve'?'applied':'rejected')
    await assert.rejects(a.owner('decide',decision))
    console.log(view.kind,result.status)
  }
  await review('mail_propose_message',{...reply,kind:'draft'})
  await review('mail_propose_message',{...reply,kind:'send'})
  await review('mail_propose_change',{kind:'label',handles:[handles[1]],value:'Review'})
  const summary=await a.owner('summary')
  if(!interactive){
    assert.deepEqual(summary,{drafts:1,accepted:1,labelled:1})
    // Lose the acknowledgement for a different payload, then restart and try
    // the exact same message. Even a new review cannot bypass the hold.
    async function ambiguous(client,outcome){
      const {id}=await client.call('mail_propose_message',{kind:'send',to:['lab@example.org'],cc:[],bcc:[],
        subject:'Uncertain result',body:'Synthetic second request.'})
      const {digest}=await client.owner('review',{id})
      return (await client.owner('decide',{id,digest,choice:'approve',outcome})).result.status
    }
    assert.equal(await ambiguous(a,'unknown'),'unknown')
    await a.close()
    const fresh=await connect()
    assert.equal(await ambiguous(fresh,'accepted'),'held')
    assert.equal((await fresh.owner('summary')).accepted,0)
    console.log('Lost acknowledgment held across worker restart.')
  }
  console.log('Synthetic mailbox',JSON.stringify(summary),'Real transmissions: 0')
}
try {
  console.log(interactive?'Simulated mail only. Owner review enabled.':'SIMULATION. Scripted decisions for invented messages only.')
  await run()
} finally {
  terminal?.close()
  await Promise.allSettled([...running].map(close=>close()))
  // Owned throwaway simulation directory, never used for live evidence.
  await rm(dir,{recursive:true,force:true})
}
