import {createHash,randomBytes} from 'node:crypto'
import {OWNER, SCOPE, fixture} from './mailbox.mjs'
import {scan} from './scan.mjs'
import {analyze,compareWindows,validateWindow,createMetadataIndex,extractActions} from './analysis.mjs'
import {proposeFilter} from './filters.mjs'
import {reconcile} from './monitor.mjs'
import {createReviewQueue,receiptFor,validateReceipt} from './review.mjs'
import {descriptors,validate} from './tools.mjs'

const token = () => randomBytes(24).toString('hex')
const check = condition => {if (!condition) throw new Error('Invalid or unavailable request')}
const ttl = 600_000
// Synthetic destination sequence shared across sessions that use the same fixture.
const archiveHigh = new WeakMap()
function allocateArchive(box,count){
  let max=archiveHigh.get(box)??0
  for (const row of box.rows) if(row.account===SCOPE.account && row.folder==='Archive'){
    if(!Number.isInteger(row.uid) || row.uid<=0 || row.uid>0xffffffff) return null
    max=Math.max(max,row.uid)
  }
  if(max+count>0xffffffff) return null
  archiveHigh.set(box,max+count)
  return max
}
const catalog = {labels:['Review','Followup','Lab Updates'],folders:['Inbox','Archive','Review']}

export function createSession(options={}) {
  check(Object.keys(options).every(k=>['profile','index','box','now','ownerChannel'].includes(k)))
  const {profile='metadata',index=false,box=fixture(),now=Date.now,ownerChannel=false}=options
  check(typeof ownerChannel==='boolean')
  const tools=descriptors(profile,index)
  const queue=createReviewQueue({now})
  const grants=new Set(), pending=new Map()
  let lastScan=null,historyUpdatedAt=null
  const handles=new Map(), reverse=new Map(), cursors=new Map(), undos=new Map()
  let history=index ? createMetadataIndex({enabled:true,ttlMs:ttl}) : null
  const historyUntil = index ? now()+ttl : 0
  const historyDeadline = performance.now()+ttl
  let stopped=false, bound='', checkpoint=null, remaining=500, bodies=5, last=0
  function close(){
    stopped=true
    history?.close()
    handles.clear()
    reverse.clear()
    cursors.clear()
    undos.clear()
    grants.clear()
    queue.clearPending()
    pending.clear()
  }
  function clock(){
    const time=now()
    check(!stopped)
    if (!Number.isSafeInteger(time) || time<last){close();check(false)}
    if (history && (time>=historyUntil || performance.now()>=historyDeadline)) {
      history.close()
      history=null
    }
    last=time
    return time
  }
  function deadline(){return {expires:clock()+ttl,expiresMono:performance.now()+ttl}}
  function expired(entry,time){return entry.expires<=time || entry.expiresMono<=performance.now()}
  function validGeneration(){
    return typeof box.generation==='string' && /^[1-9]\d{0,9}$/.test(box.generation) &&
      Number(box.generation)<=0xffffffff && Number.isSafeInteger(box.revision) && box.revision>=0
  }
  function clearHistory(){history?.clear(); historyUpdatedAt=null}
  function invalidate(){
    lastScan=null
    bound=''
    undos.clear()
    queue.clearPending()
    pending.clear()
    grants.clear()
    cursors.clear()
    handles.clear()
    reverse.clear()
    clearHistory()
  }
  function sync(){
    const time=clock()
    if (box.up!==true || !validGeneration()){invalidate();check(false)}
    const current=JSON.stringify([SCOPE.account,SCOPE.folder,box.generation,box.revision])
    if (current!==bound){
      invalidate()
      bound=current
    }
    for (const [h,entry] of handles) if(expired(entry,time)){
      grants.delete(h)
      handles.delete(h)
      reverse.delete(entry.uid)
      clearHistory()
    }
    for (const [k,entry] of cursors) if(expired(entry,time)) cursors.delete(k)
    return time
  }
  function resolve(handle){
    sync()
    const entry=handles.get(handle)
    check(entry && entry.bound===bound)
    try { return box.resolve(entry.uid) }
    catch { invalidate(); check(false) }
  }
  function project({uid,from,subject,receivedAt,unread,size}){
    let handle=reverse.get(uid)
    if(!handle){
      handle=token()
      handles.set(handle,{uid,bound,...deadline()})
      reverse.set(uid,handle)
    }
    return {handle,from,subject,receivedAt,unread,size}
  }
  function select(ids){
    sync()
    grants.clear()
    check(profile!=='metadata' && Array.isArray(ids) && ids.length>0 &&
      new Set(ids).size===ids.length && ids.length<=bodies)
    ids.forEach(resolve)
    for (const id of ids) grants.add(id)
    return {selected:ids.length}
  }
  // A page cursor drains matching headers already inspected. A continuation
  // starts the next bounded scan under the original query and fixed deadline.
  // Both are local capabilities. No raw range or filter can be substituted.
  function scanArgs(args,mode){
    if(!args.continuation) return args
    check(Object.keys(args).length===1)
    const state=cursors.get(args.continuation)
    check(state && state.mode===mode && state.bound===bound)
    return {...state.args,continuation:args.continuation}
  }
  function retain(state){
    if(!state || remaining===0) return null
    const key=token()
    cursors.set(key,state)
    return key
  }
  function find({continuation,...args},mode='list',window={}){
    const limit=Math.min(250,remaining)
    check(limit>0)
    const prior=continuation && cursors.get(continuation)
    if(continuation){
      check(prior && prior.mode===mode && prior.bound===bound)
      cursors.delete(continuation)
    }
    const {expires,expiresMono}=prior??deadline()
    const {matches:batch,coverage,next}=scan(box,args,{
      limit,mode,now:clock,resume:prior?.next,onInspect:()=>{remaining--},
    })
    if(prior) check(!expired(prior,clock()))
    lastScan=coverage.asOf
    coverage.segment=(prior?.coverage.segment??0)+1
    coverage.segmentExamined=coverage.examined
    coverage.segmentMatches=batch.length
    coverage.moreRanges=!!next
    if(prior){
      // Aggregates and cost summaries replace prior results. Keep the first
      // observation time so waiting between scans cannot close an open window.
      coverage.asOf=prior.coverage.asOf
      for(const key of ['examined','matchesObserved','intervals','omitted','bytesExamined',
        'bytesCharged','bytesRetained','elapsedMs']) coverage[key]+=prior.coverage[key]
      if(coverage.omitted){
        coverage.complete=false
        coverage.limitReason??='unsupported-header'
      }
    }
    const matches=mode==='list' || !prior ? batch : prior.matches.concat(batch)
    const state=next && remaining>0 ? {mode,bound,next,args:{...args,...window},
      coverage:{...coverage},matches:mode==='list'?null:matches,expires,expiresMono} : null
    if(mode!=='list') coverage.continuation=retain(state)
    return {matches,coverage,state,expires,expiresMono}
  }
  // Coverage is cumulative and is repeated on a cached page. The debit and
  // session balance describe this invocation, including interleaved scans.
  function budget(coverage,cached=false){
    return {budgetExhausted:remaining===0,metadataRemaining:remaining,
      metadataChargedThisCall:cached?0:coverage.segmentExamined}
  }
  function list(args){
    let page
    if(args.cursor){
      check(Object.keys(args).length===1)
      page=cursors.get(args.cursor)
      check(page && page.mode==='page' && page.bound===bound)
      cursors.delete(args.cursor)
    } else {
      const query=scanArgs(args,'list')
      page={...find(query),mode:'page',limit:query.limit??10,bound,sourceComplete:box.complete===true}
    }
    const headers=page.matches.splice(0,page.limit)
    try { box.verifyPage(headers.map(header=>header.uid)) }
    catch { invalidate(); check(false) }
    check(!expired(page,sync()) && page.bound===bound && page.sourceComplete===(box.complete===true))
    const rows=headers.map(project)
    const cursor=page.matches.length ? token() : null
    if(cursor) cursors.set(cursor,page)
    const continuation=cursor?null:retain(page.state)
    // Reading current mail must still work if the opt-in session index
    // reaches its own deadline during this page.
    if (history) {
      try { history.add(rows); historyUpdatedAt=page.coverage.asOf }
      catch { history.close(); history=null }
    }
    return {untrusted:true,...page.coverage,...budget(page.coverage,!!args.cursor),rows,cursor,continuation,
      returned:rows.length,hasMore:!!(cursor||continuation),
      ordering:page.coverage.complete && page.coverage.segment===1
        ? 'received-descending' : 'received-descending-within-segment'}
  }
  function targets(action){
    if(!action.handles) return []
    return action.handles.map(handle=>{
      const row=resolve(handle)
      return {...project(row),folder:row.folder,labels:[...row.labels]}
    })
  }
  // This is a simulated human path. Nothing in the MCP descriptor table
  // publishes review, decide, undo, an account switch or a generic dispatcher.
  function propose(action,preview=[],replyToHandle){
    const time=sync()
    for (const [id,entry] of pending) if (expired(entry,time)) pending.delete(id)
    const receipt=queue.propose(action,JSON.stringify([profile,bound,replyToHandle,preview]))
    pending.set(receipt.id,{expiresMono:performance.now()+300_000,expires:receipt.expiresAt,bound,expected:JSON.stringify(preview),replyToHandle})
    return receipt
  }
  function review(id){
    sync()
    const view=queue.review(id)
    const entry=pending.get(id)
    const current=targets(entry?.replyToHandle ? {handles:[entry.replyToHandle]} : view.action)
    check(entry?.bound===bound && entry.expected===JSON.stringify(current))
    return {...view,account:SCOPE.account,folder:SCOPE.folder,targets:current,
      replyToHandle:entry.replyToHandle??null,reversible:!!view.action.handles,simulated:true}
  }
  async function apply(action,claim,proof){
    sync()
    if(action.kind==='draft' || action.kind==='send'){
      check(action.from===OWNER)
      if(claim){
        const receipt=validateReceipt(proof,await claim(action,proof))
        if(!receipt.ok) return receipt
      }
      const sink=action.kind==='draft' ? box.drafts : box.outbox
      sink.push(action)
      return receiptFor(proof,'accepted',{ordinal:sink.length})
    }
    const rows=action.handles.map(resolve) // resolve every target before mutation
    let high=action.kind==='move' ? allocateArchive(box,rows.length) : 0
    if(high===null) return receiptFor(proof,'stale')
    const previous=rows.map(row=>({row,uid:row.uid,folder:row.folder,labels:[...row.labels],unread:row.unread}))
    for(const row of rows){
      if(action.kind==='label' && !row.labels.includes(action.value)) row.labels.push(action.value)
      if(action.kind==='move'){row.folder=action.value;row.uid=++high}
      if(action.kind==='flag') row.unread=action.value==='unread'
    }
    const changed=previous.filter(({row,folder,labels,unread}) =>
      row.folder!==folder || row.unread!==unread || JSON.stringify(row.labels)!==JSON.stringify(labels)).length
    if (!changed) return receiptFor(proof,'accepted',{changed:0})
    box.revision++
    sync()
    const undoToken=token()
    undos.set(undoToken,{previous,post:rows.map(fingerprint),revision:box.revision,generation:box.generation,...deadline()})
    sync()
    return receiptFor(proof,'accepted',{changed,undoToken})
  }
  function fingerprint(row) {
    return JSON.stringify([row.account,row.folder,row.uid,row.receivedAt,row.from,row.subject,
      row.size,row.labels,row.unread])
  }
  function undo(key){
    const time=sync()
    const record=undos.get(key)
    check(record && record.revision===box.revision && record.generation===box.generation &&
      !expired(record,time) && record.previous.every((p,i)=>box.rows.includes(p.row) &&
        fingerprint(p.row)===record.post[i] && !box.rows.some(other=>
          other!==p.row && other.account===SCOPE.account &&
          ((other.folder===p.folder && other.uid===p.uid) ||
           (other.folder===p.row.folder && other.uid===p.row.uid)))))
    undos.delete(key)
    for(const {row,...props} of record.previous) Object.assign(row,props)
    box.revision++
    sync()
    return {simulated:true,restored:record.previous.length}
  }
  function call(name,args={}){
    clock()
    validate(tools,name,args)
    if (name==='mail_status'){
      const ready=box.up===true && validGeneration()
      if(ready) sync()
      else invalidate()
      return {simulated:true,profile,ready,lastSuccessfulScan:lastScan,upstreamSync:'unknown',
        error:!box.up?'unavailable':!box.generation?'missing-generation':!ready?'invalid-generation':null,
        scope:SCOPE.folder,metadataRemaining:remaining,bodyReadsRemaining:profile==='metadata'?0:bodies,index:!!history,
        capabilities:{metadata:ready && remaining>0,ownerChannel,selectedReads:ready && grants.size>0 && bodies>0,
          review:ready && profile==='lab' && ownerChannel,monitor:profile==='lab'?'session-only':'unavailable',
          liveMail:false,delivery:false}}
    }
    if (name==='mail_monitor'){
      const {generation,revision}=box
      const available=box.up===true && validGeneration()
      if(available) sync()
      else invalidate()
      const uids=available ? box.selected().map(r=>r.uid):[]
      const snap={scope:JSON.stringify(SCOPE),at:new Date(clock()).toISOString(),generation,
        coverage:'full',generationAfter:box.generation,uids,
        complete:available && box.complete===true && box.up===true && revision===box.revision}
      const {state,notice}=reconcile(checkpoint,snap)
      checkpoint=state
      return notice
    }
    sync()
    switch(name){
      case 'mail_list': return list(args)
      case 'mail_count':
      case 'mail_analyze': {
        const {currentStart,days,...filters}=scanArgs(args,name==='mail_count'?'count':'analyze')
        check(currentStart ? !filters.since && !filters.before : !days)
        if(currentStart) validateWindow({currentStart,days})
        const count=name==='mail_count'
        const {matches,coverage}=find(filters,count?'count':'analyze',{currentStart,days})
        // Aggregate-only requests never require sender/subject or message size.
        const rows=matches.map(({uid,...row})=>({from:'',subject:'',size:0,...row,handle:String(uid)}))
        const result=analyze(rows,{complete:coverage.complete})
        const {total,unread,daily,zone}=result
        if(count) return {...coverage,...budget(coverage),total,unread,daily,zone}
        const comparison=currentStart ? compareWindows(rows,{currentStart,days,complete:coverage.complete,asOf:coverage.asOf}):undefined
        return {...result,...coverage,...budget(coverage),...(comparison?{comparison}:{})}
      }
      case 'mail_read_text':
      case 'mail_extract': {
        const selected=resolve(args.handle)
        const granted=handles.get(args.handle)
        check(bodies>0 && grants.delete(args.handle))
        bodies--
        let part
        try {
          part=box.peek(selected.uid)
          check(resolve(args.handle)===selected && handles.get(args.handle)===granted)
        } catch { invalidate();check(false) }
        const data={untrusted:true,handle:args.handle,...part}
        if(name==='mail_read_text' || part.omitted) return data
        const facts=extractActions(data)
        return {...facts,truncated:facts.truncated || data.truncated}
      }
      case 'mail_history': {
        check(history)
        const snapshot=history.search(args.query,{limit:args.limit??20})
        // Never return formerly listed headers after a row leaves this scope.
        try{
          // A total may cover hits beyond this page. Check the entire
          // session projection before exposing even a count.
          const observed=bound
          box.verifyPage([...reverse.keys()])
          sync()
          check(history && observed===bound && (historyUpdatedAt!==null || snapshot.totalMatches===0))
        } catch { invalidate(); check(false) }
        return {...snapshot,snapshot:true,lastListedScan:historyUpdatedAt}
      }
      case 'mail_filter_preview': {
        const {handles:ids,...rule}=args
        const preview=proposeFilter(rule,ids.map(h=>project(resolve(h))),catalog)
        return {...preview,untrusted:true,complete:false}
      }
      case 'mail_propose_message': {
        check([...args.to,...args.cc,...args.bcc].every(a=>/@example\.(com|org|net)$/i.test(a)))
        const {replyToHandle,...message}=args
        const preview=replyToHandle ? targets({handles:[replyToHandle]}) : []
        if(replyToHandle){
          check(args.to.length===1 && args.to[0]===preview[0].from)
          const row=resolve(replyToHandle)
          message.replySource=createHash('sha256').update(JSON.stringify([
            SCOPE.account,SCOPE.folder,box.generation,row.uid])).digest('hex')
        }
        return propose({...message,from:OWNER},preview,replyToHandle)
      }
      case 'mail_propose_change': {
        if (args.kind==='move') check(args.value==='Archive')
        if (args.kind==='label') check(args.value==='Review')
        const preview=targets(args)
        // Preserve full state for owner review and stale-target checks only.
        const visible=preview.map(({labels,...row})=>({...row,labels:labels.filter(label=>label==='Review')}))
        return {...propose(args,preview),targets:visible,untrusted:true}
      }
      default: throw new Error('Unavailable operation')
    }
  }
  function decide(id,decision,claim){
    sync()
    const entry=pending.get(id)
    return queue.decide(id,decision,(action,proof)=>{
      // Checking when the owner clicks is insufficient if the ledger is busy.
      // The simulated adapter checks this again just before handing off.
      const active=()=>{
        try {
          if(stopped || !proof.active()) return false
          sync()
          if(!entry || pending.get(id)!==entry || entry.bound!==bound) return false
          const current=targets(entry.replyToHandle ? {handles:[entry.replyToHandle]} : action)
          return entry.expected===JSON.stringify(current)
        } catch { return false }
      }
      if(!active()) return receiptFor(proof,'stale')
      return apply(action,claim,Object.freeze({...proof,active}))
    })
  }
  return Object.freeze({tools:structuredClone(tools),call,select,review,decide,undo,close})
}
