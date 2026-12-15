// Optional native integration test. No model turn, login, user config or real mail.
// Only the fresh generated test folder is trusted, only in this disposable home.
import assert from 'node:assert/strict'
import {spawn, spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {isAbsolute, join} from 'node:path'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'

const exe=process.argv[2]
if(process.argv.length!==3 || !isAbsolute(exe??'')){
  console.error('Supply the absolute path to a trusted Codex executable.')
  process.exit(2)
}
const root=realpathSync(mkdtempSync(join(tmpdir(),'bridge-reader-codex-')))
const home=join(root,'home'), cwd=join(root,'project')
const env={CODEX_HOME:home,HOME:home,USERPROFILE:home,TMPDIR:root,TMP:root,TEMP:root}
for(const key of ['PATH','SystemRoot','WINDIR','COMSPEC','PATHEXT','ProgramFiles']){
  if(process.env[key]) env[key]=process.env[key]
}
let child, closed, phase='project setup'
try{
  mkdirSync(home,{mode:0o700})
  const setup=fileURLToPath(new URL('./setup-project.mjs',import.meta.url))
  const result=spawnSync(process.execPath,[setup,cwd],{env,cwd:root,windowsHide:true,timeout:35000,stdio:'pipe'})
  assert.equal(result.status,0)
  writeFileSync(join(home,'config.toml'),'[projects.'+JSON.stringify(cwd)+']\ntrust_level = "trusted"\n',
    {flag:'wx',mode:0o600})
  phase='app-server launch'
  child=spawn(exe,['app-server','--listen','stdio://'],{
    env,cwd,windowsHide:true,timeout:60000,stdio:['pipe','pipe','ignore']
  })
  closed=new Promise(resolve=>child.once('close',resolve))
  await once(child,'spawn')
  const reader=createInterface({input:child.stdout})
  child.on('error',()=>reader.close())
  child.stdin.on('error',()=>reader.close())
  child.once('close',()=>reader.close())
  const frames=reader[Symbol.asyncIterator]()
  let seq=0
  function write(payload){child.stdin.write(JSON.stringify(payload)+'\n')}
  async function call(method,params){
    phase=method
    const id=++seq
    write({id,method,params})
    for(;;){
      const frame=await frames.next()
      assert(!frame.done)
      const reply=JSON.parse(frame.value)
      if(!Object.hasOwn(reply,'id')) continue
      // Fail closed on unexpected server requests, including approval prompts.
      assert(!reply.method && reply.id===id && !reply.error)
      return reply.result
    }
  }
  await call('initialize',{clientInfo:{name:'reader-check',version:'1'},capabilities:{}})
  write({method:'initialized',params:{}})
  const threadId=(await call('thread/start',{cwd,ephemeral:true,sandbox:'read-only'})).thread.id
  const server='proton_sample'
  let info
  for(let i=0;i<10;i++){
    const {data}=await call('mcpServerStatus/list',{threadId,detail:'toolsAndAuthOnly'})
    info=data.find(s=>s.name===server)
    if(info?.runtimeStatus==='connected' && Object.keys(info.tools).length) break
    await delay(300)
  }
  assert.equal(info?.runtimeStatus,'connected')
  assert.equal(info.serverInfo.name,'bridge-reader')
  const {version}=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'))
  assert.equal(info.serverInfo.version,version)
  assert.deepEqual(Object.keys(info.tools).sort(),['mail_count','mail_list','mail_status'])
  async function invoke(tool,args={}){
    const r=await call('mcpServer/tool/call',{threadId,server,tool,arguments:args})
    phase=tool
    assert(!r.isError)
    assert.deepEqual(JSON.parse(r.content[0].text),r.structuredContent)
    return r.structuredContent
  }
  const s=await invoke('mail_status')
  assert.deepEqual([s.simulated,s.profile,s.scope,s.bodyReadsRemaining],[true,'metadata','Review',0])
  const a=await invoke('mail_count')
  assert.deepEqual([a.total,a.unread,a.upstreamSync],[6,4,'unknown'])
  assert.deepEqual([a.metadataChargedThisCall,a.metadataRemaining],[6,s.metadataRemaining-6])
  let cursor=null
  const agenda=[]
  const seen=new Set()
  for(let page=0;page<3;page++){
    const r=await invoke('mail_list',cursor?{cursor}:{limit:2})
    assert(r.complete && r.rows.length===2)
    assert.deepEqual([r.metadataChargedThisCall,r.metadataRemaining],[page===0?6:0,s.metadataRemaining-12])
    cursor=r.cursor
    if(page<2) assert(typeof cursor==='string' && cursor.length>0)
    for(const row of r.rows){
      assert(!Object.hasOwn(row,'text'))
      seen.add(row.handle)
      if(/agenda/i.test(row.subject)) agenda.push(row.subject)
    }
  }
  assert.deepEqual([seen.size,agenda,cursor],[6,['Agenda for Friday','Older imported agenda'],null])
  const filtered=await invoke('mail_count',{subjectContains:'agenda',unread:true})
  assert.deepEqual([filtered.total,filtered.unread,filtered.metadataChargedThisCall],[1,1,6])
  const before=(await invoke('mail_status')).metadataRemaining
  assert.equal(before,s.metadataRemaining-18)
  assert.equal(before,filtered.metadataRemaining)
  const bad=await call('mcpServer/tool/call',{threadId,server,tool:'mail_list',arguments:{since:'2026-02-29T00:00:00Z'}})
  assert(bad.isError && /calendar/i.test(bad.content[0].text))
  assert.equal((await invoke('mail_status')).metadataRemaining,before)
  console.log('Codex native MCP passed. Synthetic metadata only. 6 unique headers, 4 unread, 2 agenda matches, 3 pages. Invalid date recovered.')
}catch{
  console.error('Codex native check failed during '+phase+'. No host configuration was installed.')
  process.exitCode=1
}finally{
  if(child){
    child.stdin.end()
    const timer=setTimeout(()=>child.kill(),2500)
    await closed
    clearTimeout(timer)
  }
  rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:200})
}
