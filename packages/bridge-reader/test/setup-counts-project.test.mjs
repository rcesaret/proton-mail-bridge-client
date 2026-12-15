import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {validatedCounts} from '../scripts/codex-counts-check.mjs'
import {localAbsolute} from '../scripts/setup-counts-project.mjs'

const path=name=>fileURLToPath(new URL('../scripts/'+name,import.meta.url))
const setup=path('setup-counts-project.mjs')
const diagnostic=path('codex-counts-check.mjs')
const node=realpathSync(process.execPath)

function scratch(t){
  const cwd=mkdtempSync(join(tmpdir(),'reader counts setup '))
  t.after(()=>rmSync(cwd,{recursive:true,force:true,maxRetries:3}))
  return cwd
}
function run(cwd,script,...args){
  const env={SystemRoot:process.env.SystemRoot,USERPROFILE:cwd,HOME:cwd,TEMP:cwd,TMP:cwd,TMPDIR:cwd}
  const result=spawnSync(node,[script,...args],{cwd,env,windowsHide:true,timeout:30000,encoding:'utf8'})
  assert.ifError(result.error)
  assert.equal(result.signal,null)
  return result
}

test('fresh project exposes exactly one aggregate tool and no owner configuration',t=>{
  const cwd=scratch(t),dir=join(cwd,'Private & Local')
  const result=run(cwd,setup,dir)
  assert.equal(result.status,0,result.stderr)
  assert.equal(result.stderr,'')
  assert.deepEqual(readdirSync(cwd),['Private & Local'])
  assert.deepEqual(readdirSync(dir).sort(),['.codex','.mcp.json','README.md'])
  assert.deepEqual(readdirSync(join(dir,'.codex')),['config.toml'])
  const read=name=>readFileSync(join(dir,name),'utf8')
  const args=[realpathSync(path('live-counts.mjs'))]
  assert.deepEqual(JSON.parse(read('.mcp.json')),{mcpServers:{
    proton_readonly:{type:'stdio',command:node,args}
  }})
  assert.deepEqual(read('.codex/config.toml').trim().split(/\r?\n/),[
    '[mcp_servers.proton_readonly]',
    'command = '+JSON.stringify(node),
    'args = '+JSON.stringify(args),
    'enabled_tools = ["proton_inbox_counts"]',
  ])
  const guide=read('README.md')
  assert.match(guide,/exactly once with no arguments/)
  assert.match(guide,/without retrying/)
  assert.match(guide,/retain the two counts/)
  assert.doesNotMatch(guide,/proton_sample|@|\.env|session\.v1|[A-Za-z]:\\/)
  const previous=read('.mcp.json')
  assert.equal(run(cwd,setup,dir).status,1)
  assert.equal(read('.mcp.json'),previous)
})

test('invalid destinations leave no files and redact the destination',t=>{
  const cwd=scratch(t)
  if(process.platform==='win32'){
    assert(!localAbsolute('\\unqualified'))
    assert(!localAbsolute('\\\\server\\share'))
  }
  for(const args of [[],['PRIVATE_CANARY'],[join(cwd,'PRIVATE_CANARY'),'extra'],[join(cwd,'absent','PRIVATE_CANARY')]]){
    const r=run(cwd,setup,...args)
    assert.equal(r.status,1)
    assert.equal(r.stdout,'')
    assert.doesNotMatch(r.stderr,/PRIVATE_CANARY/)
  }
  assert.deepEqual(readdirSync(cwd),[])
})

test('setup sends only initialization and discovery, rejects an unexpected tool before writing',t=>{
  const cwd=scratch(t),scripts=join(cwd,'scripts')
  mkdirSync(scripts)
  const copy=join(scripts,'setup-counts-project.mjs')
  copyFileSync(setup,copy)
  writeFileSync(join(cwd,'package.json'),JSON.stringify({version:'0.2.0'}))
  const record=join(cwd,'requests')
  writeFileSync(join(scripts,'live-counts.mjs'),[
    "import {readFileSync,writeFileSync} from 'node:fs'",
    'writeFileSync('+JSON.stringify(record)+',readFileSync(0))',
    "console.log(JSON.stringify({id:1,result:{serverInfo:{name:'bridge-reader',version:'0.2.0'},capabilities:{tools:{}}}}))",
    "console.log(JSON.stringify({id:2,result:{tools:[{name:'PRIVATE_CANARY'}]}}))",
  ].join('\n'))
  const result=run(cwd,copy,join(cwd,'unsafe'))
  assert.equal(result.status,1)
  assert.equal(result.stdout,'')
  assert.doesNotMatch(result.stderr,/PRIVATE_CANARY/)
  assert.deepEqual(readFileSync(record,'utf8').trim().split('\n').map(s=>JSON.parse(s).method),
    ['initialize','notifications/initialized','tools/list'])
  assert.deepEqual(readdirSync(cwd).sort(),['package.json','requests','scripts'])
})

test('native diagnostic rejects bad options or missing executable without starting a host or retaining files',t=>{
  const cwd=scratch(t),name='PRIVATE_CANARY.exe',abs=join(cwd,name)
  for(const [args,status] of [[[name],2],[[abs,'--unexpected'],2],[[abs,'--discover-only'],1]]){
    const r=run(cwd,diagnostic,...args)
    assert.equal(r.status,status)
    assert.equal(r.stdout,'')
    assert.doesNotMatch(r.stderr,/PRIVATE_CANARY/)
    assert.deepEqual(readdirSync(cwd),[])
  }
})

test('native diagnostic accepts only matching, recent aggregate results',()=>{
  const now=Date.UTC(2026,0,1)
  const expected={source:'Proton Mail Bridge',scope:'INBOX',readOnly:true,
    asOf:new Date(now).toISOString(),total:3,unread:2,upstreamSync:'unknown'}
  function reply(fields={}){
    const structuredContent={...expected,...fields}
    return {structuredContent,content:[{type:'text',text:JSON.stringify(structuredContent)}]}
  }
  assert.deepEqual(validatedCounts(reply(),now),expected)
  for(const change of [{source:'fixture'},{readOnly:false},{upstreamSync:'complete'},{scope:'Other'},
    {total:1},{total:2**32},{unread:-1},{unread:1.1},{asOf:new Date(now-45000).toISOString()},
    {asOf:new Date(now+2001).toISOString()},{header:'PRIVATE_CANARY'}]){
    assert.throws(()=>validatedCounts(reply(change),now))
  }
  assert.throws(()=>validatedCounts({...reply(),isError:true},now))
  assert.throws(()=>validatedCounts({...reply(),content:reply({total:4}).content},now))
})
