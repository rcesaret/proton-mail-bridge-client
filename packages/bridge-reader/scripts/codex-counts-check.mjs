// One native Codex MCP call, without a model turn or lasting host settings.
// --discover-only checks the tool list without making that call.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {homedir,tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {identity,localAbsolute,server,setupCountsProject,tool} from './setup-counts-project.mjs'

export function validatedCounts(reply,now=Date.now()){
  assert(!reply.isError && reply.content.length===1 && reply.content[0].type==='text')
  const result=reply.structuredContent
  assert.deepEqual(JSON.parse(reply.content[0].text),result)
  const {total,unread,asOf}=result
  assert(Number.isInteger(total) && total>=0 && total<=0xffffffff)
  assert(Number.isInteger(unread) && unread>=0 && unread<=total)
  assert(typeof asOf==='string' && new Date(asOf).toISOString()===asOf)
  const age=now-Date.parse(asOf)
  assert(age>=-2000 && age<45000)
  const counts={source:'Proton Mail Bridge',scope:'INBOX',readOnly:true,asOf,total,unread,upstreamSync:'unknown'}
  assert.deepEqual(result,counts)
  return counts
}

async function diagnose(exe,discoverOnly,mail){
  const full=mail?await import('./setup-mail-project.mjs'):null
  const service=mail?full.server:server
  const expected=mail?[...full.tools].sort():[tool]
  let root,child,closed,phase='project setup'
  try{
    root=realpathSync(mkdtempSync(join(tmpdir(),'reader-counts-check-')))
    const home=join(root,'home'),cwd=join(root,'project')
    mkdirSync(home,{mode:0o700})
    const setup=mail?full.setupMailProject:setupCountsProject
    setup(cwd,discoverOnly?undefined:homedir())
    writeFileSync(join(home,'config.toml'),'[projects.'+JSON.stringify(cwd)+']\ntrust_level = "trusted"\n',
      {flag:'wx',mode:0o600})
    const env={CODEX_HOME:home,HOME:home,USERPROFILE:home,TMPDIR:root,TEMP:root,TMP:root}
    for(const key of ['PATH','SystemRoot','WINDIR','COMSPEC','PATHEXT','ProgramFiles']){
      if(process.env[key]) env[key]=process.env[key]
    }
    phase='app-server launch'
    child=spawn(realpathSync(exe),['app-server','--listen','stdio://'],{
      cwd,env,windowsHide:true,timeout:60000,stdio:['pipe','pipe','ignore']
    })
    closed=new Promise(resolve=>child.once('close',resolve))
    await once(child,'spawn')
    const reader=createInterface({input:child.stdout})
    child.on('error',()=>reader.close())
    child.stdin.on('error',()=>reader.close())
    child.once('close',()=>reader.close())
    const frames=reader[Symbol.asyncIterator]()
    let seq=0
    function write(message){child.stdin.write(JSON.stringify(message)+'\n')}
    async function call(method,params){
      phase=method
      const id=++seq
      write({id,method,params})
      for(;;){
        const frame=await frames.next()
        assert(!frame.done)
        const reply=JSON.parse(frame.value)
        if(!Object.hasOwn(reply,'id'))continue
        // Never handle host requests for approvals or interaction.
        assert(!reply.method && reply.id===id && !reply.error)
        return reply.result
      }
    }
    await call('initialize',{clientInfo:{name:'inbox-counts-check',version:'1'},capabilities:{}})
    write({method:'initialized',params:{}})
    const threadId=(await call('thread/start',{cwd,ephemeral:true,sandbox:'read-only'})).thread.id
    let info
    for(let i=0;i<15;i++){
      const {data}=await call('mcpServerStatus/list',{threadId,detail:'toolsAndAuthOnly'})
      info=data.find(s=>s.name===service)
      if(info?.runtimeStatus==='connected' && Object.keys(info.tools).length)break
      await delay(300)
    }
    phase='counts server identity'
    assert.equal(info?.runtimeStatus,'connected')
    assert.equal(info.serverInfo.name,identity.name)
    assert.equal(info.serverInfo.version,identity.version)
    assert.deepEqual(Object.keys(info.tools).sort(),expected)
    if(discoverOnly){
      console.log(mail?'Codex discovered all '+expected.length+' Proton Mail tools. No mailbox query was made.':
        'Codex discovered the Inbox counts tool. No mailbox query was made.')
      return
    }
    const reply=await call('mcpServer/tool/call',{threadId,server:service,tool,arguments:{}})
    phase='Inbox counts verification'
    console.log(JSON.stringify(validatedCounts(reply)))
  }catch{
    console.error('Codex counts check failed during '+phase+'. No retry.')
    process.exitCode=1
  }finally{
    if(child){
      child.stdin.end()
      const timer=setTimeout(()=>child.kill(),2500)
      await closed
      clearTimeout(timer)
    }
    if(root)rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:200})
  }
}

if(process.argv[1] && realpathSync(process.argv[1])===fileURLToPath(import.meta.url)){
  const [exe,flag]=process.argv.slice(2)
  if(!localAbsolute(exe) || process.argv.length>4 || ![undefined,'--discover-only','--mail-discover','--mail-counts'].includes(flag)){
    console.error('Supply an absolute trusted Codex executable path, optionally followed by --discover-only, --mail-discover or --mail-counts.')
    process.exitCode=2
  }else{
    try{await diagnose(exe,flag==='--discover-only'||flag==='--mail-discover',flag?.startsWith('--mail-'))}
    catch{console.error('Codex counts diagnostic cleanup failed.');process.exitCode=1}
  }
}
