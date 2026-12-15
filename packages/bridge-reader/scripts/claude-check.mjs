// Optional Windows check. Supply trusted absolute paths to Desktop's managed
// executable and an installed Agent SDK directory. Never submit a prompt.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {isAbsolute,join,relative} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath,pathToFileURL} from 'node:url'

const paths=process.argv.slice(2)
const counts=paths.length===3 && paths[2]==='--counts'
const mail=paths.length===3 && paths[2]==='--mail'
if(counts||mail)paths.pop()
if(paths.length!==2 || !paths.every(isAbsolute)){
  console.error('Supply absolute paths to the Desktop-managed Claude executable and the Claude Agent SDK directory.')
  process.exit(2)
}
const json=path=>JSON.parse(readFileSync(path,'utf8'))
let root,child,closed,session,timer,finish,closing=false,phase='path validation'
const stop=new Promise(resolve=>{finish=resolve})
// Keep the SDK control channel open without yielding a user message.
async function* silent(){await stop}

async function check(){
  const [exe,sdk]=paths.map(path=>realpathSync(path))
  assert.equal(process.platform,'win32')
  const parent=realpathSync(join(process.env.APPDATA,'Claude','claude-code'))
  assert.match(relative(parent,exe),/^\d+\.\d+\.\d+\\[a-f0-9]+\\claude\.exe$/i)
  assert.equal(json(join(sdk,'package.json')).name,'@anthropic-ai/claude-agent-sdk')
  const {version}=json(new URL('../package.json',import.meta.url))
  const name=mail?'proton_mail':counts?'proton_readonly':'proton_sample'
  const reader=fileURLToPath(new URL(mail?'./mail-mcp.mjs':counts?'./live-counts.mjs':'../src/stdio.mjs',import.meta.url))
  const expected=mail?[...(await import('./setup-mail-project.mjs')).tools].sort():counts?['proton_inbox_counts']:['mail_count','mail_list','mail_status']
  const mcpServers={[name]:{type:'stdio',command:realpathSync(process.execPath),args:mail||counts?[reader]:[reader,'metadata']}}
  phase='SDK loading'
  const {query}=await import(pathToFileURL(join(sdk,'sdk.mjs')))
  assert(!closing)
  root=realpathSync(mkdtempSync(join(tmpdir(),'bridge-reader-claude-')))
  const home=join(root,'home'),cwd=join(root,'project')
  for(const path of [home,cwd]) mkdirSync(path,{mode:0o700})
  const env={CLAUDE_CONFIG_DIR:home,HOME:home,USERPROFILE:home,LOCALAPPDATA:home,APPDATA:home,
    TMP:root,TEMP:root,TMPDIR:root,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
    DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1'}
  for(const key of ['PATH','SystemRoot','WINDIR','COMSPEC','PATHEXT','ProgramFiles']){
    if(process.env[key]) env[key]=process.env[key]
  }
  phase='managed CLI launch'
  session=query({prompt:silent(),options:{
    cwd,env,pathToClaudeCodeExecutable:exe,tools:[],mcpServers,strictMcpConfig:true,
    permissionMode:'dontAsk',settingSources:[],persistSession:false,stderr:()=>{},
    extraArgs:{restricted:null,'no-chrome':null,'disable-slash-commands':null},
    spawnClaudeCodeProcess({command,args,signal}){
      assert(!closing && !child && realpathSync(command)===exe)
      for(const flag of ['--strict-mcp-config','--restricted','--no-session-persistence']) assert(args.includes(flag))
      // Never let an SDK default select a bundled command or inherit credentials.
      child=spawn(exe,args,{env,cwd,signal,stdio:'pipe',windowsHide:true,timeout:30000})
      closed=new Promise(resolve=>child.once('close',resolve))
      return child
    },
  }})
  phase='MCP discovery'
  while(!closing){
    const servers=await session.mcpServerStatus()
    if(!servers.length || servers[0].status==='pending'){await delay(300);continue}
    const [server]=servers
    assert(child?.pid && servers.length===1 && server.name===name)
    assert.equal(server.status,'connected')
    assert.equal(server.serverInfo.name,'bridge-reader')
    assert.equal(server.serverInfo.version,version)
    assert.deepEqual(server.tools.map(t=>t.name).sort(),expected)
    return
  }
}

try{
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error()),30000)})
  await Promise.race([check(),timeout])
}catch{
  console.error('Claude discovery check failed during '+phase+'.')
  process.exitCode=1
}finally{
  closing=true
  clearTimeout(timer)
  finish()
  try{session?.close()}catch{}
  if(child){
    const force=setTimeout(()=>child.kill(),2000)
    await closed
    clearTimeout(force)
  }
  try{if(root) rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:200})}
  catch{console.error('Could not remove the temporary Claude check directory.');process.exitCode=1}
}
if(!process.exitCode) console.log('Desktop-managed Claude Code discovered '+(mail?'the complete Proton Mail tool set':counts?'only the Inbox count tool':'the three synthetic metadata tools')+'. No model turn or tool execution.')
