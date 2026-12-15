import {randomBytes} from 'node:crypto'
import {OWNER, SCOPE, fixture} from './mailbox.mjs'
import {analyze,createMetadataIndex,extractActions} from './analysis.mjs'
import {proposeFilter} from './filters.mjs'
import {reconcile} from './monitor.mjs'
import {createReviewQueue} from './review.mjs'
import {descriptors,validate} from './tools.mjs'

const token = () => randomBytes(24).toString('hex')
const check = condition => {if (!condition) throw new Error('Invalid or unavailable request')}
const fold = s => s.normalize('NFC').toLowerCase()
const ttl = 600_000
const epoch = value => {
  check(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value))
  const ms = Date.parse(value)
  check(Number.isFinite(ms) && new Date(ms).toISOString()===value.replace(/(:\d\d)Z$/,'$1.000Z'))
  return ms
}

export function createSession(options={}) {
  check(Object.keys(options).every(k=>['profile','index','box','now'].includes(k)))
  const {profile='metadata',index=false,box=fixture(),now=Date.now}=options
  const tools=descriptors(profile,index)
  const queue=createReviewQueue({now})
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
      handles.clear()
      reverse.clear()
      cursors.clear()
      history?.clear()
      bound=current
    }
    for (const [h,entry] of handles) if(entry.expires<=time){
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
  function find(args){
    const since=args.since ? epoch(args.since) : -Infinity
    const before=args.before ? epoch(args.before) : Infinity
    check(since<before)
    const max=Math.min(250,remaining)
    check(max>0)
    const {rows,complete}=box.headers(max)
    remaining-=rows.length
    const ids=new Set()
    for(const row of rows){
      check(Number.isInteger(row.uid) && row.uid>0 && row.uid<=0xffff_ffff && !ids.has(row.uid))
      // Malformed headers cannot silently fall out of an otherwise complete scan.
      check(typeof row.receivedAt==='string')
      epoch(row.receivedAt)
      check(typeof row.from==='string' && row.from.length<=512 &&
            typeof row.subject==='string' && row.subject.length<=1024 &&
            !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(row.from+row.subject) &&
            typeof row.unread==='boolean' && Number.isSafeInteger(row.size) && row.size>=0)
      ids.add(row.uid)
    }
    // Sorting by INTERNALDATE preserves the order of imported mail.
    const matches=rows.filter(r=>Date.parse(r.receivedAt)>=since && Date.parse(r.receivedAt)<before &&
      (!args.from || fold(r.from).includes(fold(args.from))) &&
      (!args.subjectContains || fold(r.subject).includes(fold(args.subjectContains))))
      .sort((a,b)=>Date.parse(b.receivedAt)-Date.parse(a.receivedAt) || b.uid-a.uid)
    return {matches,coverage:{complete,examined:rows.length,scope:SCOPE.folder,asOf:new Date(clock()).toISOString()}}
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
    return {untrusted:true,...page.coverage,rows,cursor}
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
  function review(id){
    sync()
    const view=queue.review(id)
    return {...view,targets:targets(view.action)}
  }
  function apply(action){
    sync()
    if(action.kind==='draft' || action.kind==='send'){
      check(action.from===OWNER)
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
    box.revision++
    const undoToken=token()
    undos.clear()
    undos.set(undoToken,{previous,revision:box.revision,generation:box.generation,expires:clock()+ttl})
    sync()
    return {simulated:true,changed:rows.length,undoToken}
  }
  function undo(key){
    const time=sync()
    const record=undos.get(key)
    check(record && record.revision===box.revision && record.generation===box.generation &&
      record.expires>time && record.previous.every(p=>box.rows.includes(p.row)))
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
        const {matches,coverage}=find(args)
        const result=analyze(matches.map(({uid,...row})=>({...row,handle:String(uid)})),
          {complete:coverage.complete})
        const {total,unread,daily,zone}=result
        if(name==='mail_count') return {...coverage,total,unread,daily,zone}
        return {...result,...coverage}
      }
      case 'mail_read_text':
      case 'mail_extract': {
        const {uid}=resolve(args.handle)
        check(bodies>0)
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
        const preview=proposeFilter(rule,ids.map(h=>project(resolve(h))))
        return {...preview,untrusted:true,complete:false}
      }
      case 'mail_propose_message': {
        check([...args.to,...args.cc,...args.bcc].every(a=>/@example\.(com|org|net)$/i.test(a)))
        return queue.propose({...args,from:OWNER})
      }
      case 'mail_propose_change': {
        if (args.kind==='move') check(args.value==='Archive')
        if (args.kind==='label') check(args.value==='Review')
        const preview=targets(args)
        return {...queue.propose(args),targets:preview,untrusted:true}
      }
      default: throw new Error('Unavailable operation')
    }
  }
  function decide(id,decision){
    sync()
    return queue.decide(id,decision,apply)
  }
  return Object.freeze({tools:structuredClone(tools),call,review,decide,undo,close})
}
