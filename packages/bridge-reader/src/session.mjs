import {randomBytes} from 'node:crypto'
import {OWNER, SCOPE, fixture} from './mailbox.mjs'
import {scan} from './scan.mjs'
import {analyze,compareWindows,createMetadataIndex,extractActions} from './analysis.mjs'
import {proposeFilter} from './filters.mjs'
import {reconcile} from './monitor.mjs'
import {createReviewQueue} from './review.mjs'
import {descriptors,validate} from './tools.mjs'

const token = () => randomBytes(24).toString('hex')
const check = condition => {if (!condition) throw new Error('Invalid or unavailable request')}
const ttl = 600_000
const catalog = {labels:['Review','Followup','Lab Updates'],folders:['Inbox','Archive','Review']}

export function createSession(options={}) {
  check(Object.keys(options).every(k=>['profile','index','box','now'].includes(k)))
  const {profile='metadata',index=false,box=fixture(),now=Date.now}=options
  const tools=descriptors(profile,index)
  const queue=createReviewQueue({now})
  const grants=new Set(), pending=new Map()
  let lastScan=null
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
  function sync(){
    const time=clock()
    check(box.up && typeof box.generation==='string' && box.generation.length>0)
    const current=JSON.stringify([SCOPE.account,SCOPE.folder,box.generation,box.revision])
    if (current!==bound){
      grants.clear()
      handles.clear()
      reverse.clear()
      cursors.clear()
      history?.clear()
      bound=current
    }
    for (const [h,entry] of handles) if(entry.expires<=time){
      grants.delete(h)
      handles.delete(h)
      reverse.delete(entry.uid)
      history?.clear()
    }
    for (const [k,entry] of cursors) if(entry.expires<=time) cursors.delete(k)
    return time
  }
  function resolve(handle){
    sync()
    const entry=handles.get(handle)
    check(entry && entry.bound===bound)
    return box.resolve(entry.uid)
  }
  function project({uid,from,subject,receivedAt,unread,size}){
    let handle=reverse.get(uid)
    if(!handle){
      handle=token()
      handles.set(handle,{uid,bound,expires:clock()+ttl})
      reverse.set(uid,handle)
    }
    return {handle,from,subject,receivedAt,unread,size}
  }
  function select(ids){
    sync()
    check(profile!=='metadata' && Array.isArray(ids) && ids.length>0 &&
      new Set(ids).size===ids.length && ids.length<=bodies)
    ids.forEach(resolve)
    grants.clear()
    for (const id of ids) grants.add(id)
    return {selected:ids.length}
  }
  function find(args,mode='list'){
    const limit=Math.min(250,remaining)
    check(limit>0)
    const result=scan(box,args,{limit,mode,now:clock})
    remaining-=result.coverage.examined
    lastScan=result.coverage.asOf
    return result
  }
  function list(args){
    let page
    if(args.cursor){
      check(Object.keys(args).length===1)
      page=cursors.get(args.cursor)
      check(page && page.bound===bound)
      cursors.delete(args.cursor)
    } else {
      page={...find(args),limit:args.limit??10,bound,expires:clock()+ttl}
    }
    const rows=page.matches.splice(0,page.limit).map(header=>{
      box.resolve(header.uid)
      return project(header)
    })
    const cursor=page.matches.length ? token() : null
    if(cursor) cursors.set(cursor,page)
    // Reading current mail must still work if the opt-in session index
    // reaches its own deadline during this page.
    if (history) {
      try { history.add(rows) }
      catch { history.close(); history=null }
    }
    return {untrusted:true,...page.coverage,rows,cursor,returned:rows.length,hasMore:!!cursor}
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
    for (const [id,entry] of pending) if (entry.expires<=time) pending.delete(id)
    const receipt=queue.propose(action,JSON.stringify([profile,bound,replyToHandle,preview]))
    pending.set(receipt.id,{expires:receipt.expiresAt,bound,expected:JSON.stringify(preview),replyToHandle})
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
  async function apply(action,claim){
    sync()
    if(action.kind==='draft' || action.kind==='send'){
      check(action.from===OWNER)
      if(claim){
        const receipt=await claim(action)
        if(receipt.status!=='accepted') return {...receipt,ok:false,simulated:true}
      }
      const sink=action.kind==='draft' ? box.drafts : box.outbox
      sink.push(action)
      return {simulated:true,kind:action.kind,ordinal:sink.length}
    }
    const rows=action.handles.map(resolve) // resolve every target before mutation
    const previous=rows.map(row=>({row,folder:row.folder,labels:[...row.labels],unread:row.unread}))
    for(const row of rows){
      if(action.kind==='label' && !row.labels.includes(action.value)) row.labels.push(action.value)
      if(action.kind==='move') row.folder=action.value
      if(action.kind==='flag') row.unread=action.value==='unread'
    }
    const changed=previous.filter(({row,folder,labels,unread}) =>
      row.folder!==folder || row.unread!==unread || JSON.stringify(row.labels)!==JSON.stringify(labels)).length
    if (!changed) return {simulated:true,changed:0}
    box.revision++
    const undoToken=token()
    undos.clear()
    undos.set(undoToken,{previous,post:rows.map(fingerprint),revision:box.revision,generation:box.generation,expires:clock()+ttl})
    sync()
    return {simulated:true,changed,undoToken}
  }
  function fingerprint(row) {
    return JSON.stringify([row.account,row.folder,row.uid,row.receivedAt,row.from,row.subject,
      row.size,row.labels,row.unread])
  }
  function undo(key){
    const time=sync()
    const record=undos.get(key)
    check(record && record.revision===box.revision && record.generation===box.generation &&
      record.expires>time && record.previous.every((p,i)=>box.rows.includes(p.row) &&
        fingerprint(p.row)===record.post[i]))
    undos.delete(key)
    for(const {row,...props} of record.previous) Object.assign(row,props)
    box.revision++
    sync()
    return {simulated:true,restored:record.previous.length}
  }
  function call(name,args={}){
    clock()
    validate(tools,name,args)
    if (name==='mail_status') return {simulated:true,profile,ready:!!box.up && !!box.generation,
      lastSuccessfulScan:lastScan,upstreamSync:'unknown',
      error:!box.up?'unavailable':!box.generation?'missing-generation':null,
      scope:SCOPE.folder,metadataRemaining:remaining,bodyReadsRemaining:profile==='metadata'?0:bodies,index:!!history}
    if (name==='mail_monitor'){
      const snap={scope:JSON.stringify(SCOPE),at:new Date(clock()).toISOString(),generation:box.generation,
        complete:box.complete && box.up,uids:box.up && box.generation ? box.selected().map(r=>r.uid):[]}
      const {state,notice}=reconcile(checkpoint,snap)
      checkpoint=state
      return notice
    }
    sync()
    switch(name){
      case 'mail_list': return list(args)
      case 'mail_count':
      case 'mail_analyze': {
        const {currentStart,days,...filters}=args
        check(currentStart ? !filters.since && !filters.before : !days)
        const count=name==='mail_count'
        const {matches,coverage}=find(filters,count?'count':'analyze')
        // Aggregate-only requests never require sender/subject or message size.
        const rows=matches.map(({uid,...row})=>({from:'',subject:'',size:0,...row,handle:String(uid)}))
        const result=analyze(rows,{complete:coverage.complete})
        const {total,unread,daily,zone}=result
        if(count) return {...coverage,total,unread,daily,zone}
        const comparison=currentStart ? compareWindows(rows,{currentStart,days,complete:coverage.complete}):undefined
        return {...result,...coverage,...(comparison?{comparison}:{})}
      }
      case 'mail_read_text':
      case 'mail_extract': {
        const {uid}=resolve(args.handle)
        check(bodies>0 && grants.delete(args.handle))
        bodies--
        const part=box.peek(uid)
        const data={untrusted:true,handle:args.handle,...part}
        if(name==='mail_read_text' || part.omitted) return data
        const facts=extractActions(data)
        return {...facts,truncated:facts.truncated || data.truncated}
      }
      case 'mail_history': {
        check(history)
        return history.search(args.query,{limit:args.limit??20})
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
        if(replyToHandle) check(args.to.length===1 && args.to[0]===preview[0].from)
        return propose({...message,from:OWNER},preview,replyToHandle)
      }
      case 'mail_propose_change': {
        if (args.kind==='move') check(args.value==='Archive')
        if (args.kind==='label') check(args.value==='Review')
        const preview=targets(args)
        return {...propose(args,preview),targets:preview,untrusted:true}
      }
      default: throw new Error('Unavailable operation')
    }
  }
  function decide(id,decision,claim){
    sync()
    const entry=pending.get(id)
    return queue.decide(id,decision,action=>{
      const current=targets(entry?.replyToHandle ? {handles:[entry.replyToHandle]} : action)
      check(entry?.bound===bound && entry.expected===JSON.stringify(current))
      return apply(action,claim)
    })
  }
  return Object.freeze({tools:structuredClone(tools),call,select,review,decide,undo,close})
}
