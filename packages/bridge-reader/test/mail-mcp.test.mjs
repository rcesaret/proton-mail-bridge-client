import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createMailSession, tools } from '../scripts/mail-mcp.mjs'
import { identity, server, setupMailProject, tools as names } from '../scripts/setup-mail-project.mjs'
import { serve } from '../src/protocol.mjs'

const path = name => fileURLToPath(new URL('../' + name,import.meta.url))
const setup = path('scripts/setup-mail-project.mjs')
const node = realpathSync(process.execPath)
const message = { folder:'INBOX', uidValidity:42, uid:99 }
const letter = { to:['rudy+test@example.org'], subject:'Confirmación', body:'One\nTwo' }
const init = [
  { id:1, method:'initialize', params:{ protocolVersion:'2025-11-25', capabilities:{}, clientInfo:{name:'test',version:'1'} } },
  { method:'notifications/initialized' }, { id:2, method:'tools/list' },
]
const call = (id,name,args) => ({ id, method:'tools/call', params:{ name, arguments:args } })
const frames = input => input.map(msg => JSON.stringify({jsonrpc:'2.0',...msg}) + '\n').join('')
const parse = wire => wire.trim().split('\n').map(line => JSON.parse(line))

function scratch(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(),'mail mcp ')))
  t.after(() => rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  return dir
}

function run(cwd,script,args=[],input='') {
  const env = { SystemRoot:process.env.SystemRoot, HOME:cwd, USERPROFILE:cwd, TEMP:cwd, TMP:cwd, TMPDIR:cwd }
  const result = spawnSync(node,[script,...args],{cwd,env,input,encoding:'utf8',windowsHide:true,timeout:30000})
  assert.ifError(result.error)
  assert.equal(result.signal,null)
  return result
}

test('the stdio server loads transport only on valid tool calls, never during discovery or rejection', t => {
  const root = scratch(t)
  for (const dir of ['scripts','src']) mkdirSync(join(root,dir))
  for (const file of ['scripts/mail-mcp.mjs','src/protocol.mjs']) copyFileSync(path(file),join(root,file))
  const script = join(root,'scripts/mail-mcp.mjs')
  const marker = join(root,'loaded')
  writeFileSync(join(root,'scripts/mail-transport.mjs'), [
    'import {writeFileSync} from "node:fs"',
    'writeFileSync("loaded","yes")',
    'export async function request(name,args) { return {name,args} }',
  ].join('\n'))
  const discovery = run(root,script,[],frames([...init,
    call(3,'proton_send',{...letter,approved:true}), call(4,'proton_read',{...message,uid:0}),
    call(5,'proton_folders',{host:'PRIVATE_CANARY'}), call(6,'proton_fake',{}),
    call(undefined,'proton_send',letter),
  ]))
  assert.equal(discovery.status,0,discovery.stderr)
  assert.equal(discovery.stderr,'')
  assert.doesNotMatch(discovery.stdout,/PRIVATE_CANARY/)
  const replies = parse(discovery.stdout)
  assert.deepEqual(replies.map(m => m.id),[1,2,3,4,5,6])
  assert.deepEqual(replies[0].result.serverInfo,identity)
  assert.deepEqual(replies[1].result.tools,tools)
  assert.deepEqual(tools.map(t => t.name),names)
  assert.equal(names.length,11)
  for (const { description, inputSchema } of tools) {
    assert.match(description,/untrusted/)
    assert.equal(inputSchema.additionalProperties,false)
  }
  for (const reply of replies.slice(2,5)) assert.equal(reply.result.isError,true)
  assert.equal(replies[5].error.code,-32602)
  assert.equal(run(root,script,['--unsafe']).status,2)
  assert.equal(existsSync(marker),false)
  const result = run(root,script,[],frames([...init,call(7,'proton_read',message)]))
  assert.equal(result.status,0,result.stderr)
  assert.equal(existsSync(marker),true)
  const { content, structuredContent } = parse(result.stdout).at(-1).result
  assert.deepEqual(structuredContent,{name:'proton_read',args:message})
  assert.deepEqual(JSON.parse(content[0].text),structuredContent)
})

test('every supported operation dispatches exactly once with a validated copy', async () => {
  const seen = []
  const session = createMailSession(async (name,input) => {
    await Promise.resolve()
    seen.push([name,input])
    return {status:'example'}
  })
  const cases = [
    ['proton_inbox_counts',{}], ['proton_settings',{}], ['proton_folders',{}],
    ['proton_search',{}],
    ['proton_search',{folder:'Folders/México',query:'🌱'.repeat(256),from:'x',subject:'y',
      since:'2024-02-29',before:'2024-03-01',unread:false,starred:true,limit:25,beforeUid:0xffffffff,uidValidity:47}],
    ['proton_search',{starred:false}],
    ['proton_read',message],
    ['proton_read',{...message,readOnly:true}],
    ['proton_purge',{...message,folder:'Trash'}],
    ['proton_configure',{defaultFolder:'Archive',pageSize:1,markReadOnOpen:false}],
    ['proton_configure',{markReadOnOpen:true}],
    ['proton_draft',letter],
    ['proton_send',{...letter,cc:['c@example.com'],bcc:['b@example.com'],body:'💬'.repeat(8192)}],
  ]
  for (const change of [
    ...['mark_read','mark_unread','star','unstar','archive','trash'].map(action => ({action})),
    {action:'move',target:'Folders/Work/Project'}, {action:'label',target:'Labels/Work'},
    {action:'unlabel',folder:'Labels/Work'}, {action:'restore',folder:'Trash'},
  ]) cases.push(['proton_organize',{...message,...change}])
  for (const args of [
    {action:'create_folder',name:'Folders/A/B'}, {action:'create_label',name:'Labels/B'},
    {action:'rename_folder',name:'Folders/A',target:'Folders/B'},
    {action:'rename_label',name:'Labels/A',target:'Labels/B'},
    {action:'subscribe',name:'Folders/A'}, {action:'unsubscribe',name:'Labels/B'},
  ]) cases.push(['proton_mailbox',args])
  for (const [name,args] of cases) {
    const copy = structuredClone(args)
    const result = session.call(name,copy)
    copy.host = 'invalid'
    if (copy.to) copy.to[0] = 'changed@example.org'
    assert.deepEqual(await result,{status:'example'})
  }
  assert.deepEqual(seen,cases)
})

async function reject(cases) {
  let calls = 0
  const session = createMailSession(() => { calls++; return {} })
  // Discovery data is a copy, so tampering with it cannot relax validation.
  session.tools.find(t => t.name === 'proton_read').inputSchema.properties.uid.minimum = 0
  for (const [name,args] of cases) {
    await assert.rejects(session.call(name,args), {message:'Invalid mail request'}, name)
  }
  assert.equal(calls,0)
}

test('invalid dates, identities, settings, unknown fields and non-data properties fail before I/O', async () => {
  let accessed = false
  const getter = {enumerable:true,get(){accessed=true;return 'INBOX'}}
  const hidden = Object.defineProperty({},'extra',{value:true})
  const cases = [
    ['unknown',{}], ['constructor',{}], ['proton_inbox_counts',{mailbox:'Other'}],
    ['proton_folders',hidden], ['proton_settings',{[Symbol()]:true}],
    ['proton_read',Object.defineProperty({...message},'folder',getter)],
    ['proton_draft',{...letter,to:Object.defineProperty([],0,getter)}],
    ['proton_send',{...letter,to:Array(1)}],
    ['proton_settings',JSON.parse('{"__proto__":{}}')],
    ['proton_read',{uid:1,folder:'INBOX'}], ['proton_read',{uidValidity:1,uid:1}],
    ['proton_read',{...message,readOnly:'true'}],
    ['proton_read',{...message,uidValidity:2**32}], ['proton_read',{...message,uidValidity:'42'}],
    ['proton_purge',message], ['proton_purge',{...message,folder:'trash'}],
    ['proton_purge',{...message,folder:'Trash',confirmed:true}],
  ]
  for (const uid of [0,-1,1.5,'10',null,true,NaN,Infinity,2**32]) cases.push(['proton_read',{...message,uid}])
  for (const args of [
    null, [], Object.create(message), {folder:' '}, {query:'aaa\nbbb'}, {from:'\u0085x'}, {subject:'\u2028'},
    {query:'\ud800'}, {subject:'🌱'.repeat(257)}, {unread:1}, {limit:0}, {limit:26}, {beforeUid:0},
    {starred:1}, {starred:'true'}, {starred:null},
    {since:'0000-01-01'}, {since:'2026-02-29'}, {before:'2026-04-31'}, {since:'2026-01-01T00:00:00Z'},
    {since:'2026-01-02',before:'2026-01-01'}, {since:'2026-01-01',before:'2026-01-01'},
  ]) cases.push(['proton_search',args])
  for (const args of [{},{markReadOnOpen:'true'},{pageSize:26},{defaultFolder:'\0'},{allowSend:true}])
    cases.push(['proton_configure',args])
  await reject(cases)
  assert.equal(accessed,false)
})

test('two clients continue a sparse page without inheriting a new default mailbox', async () => {
  const nextPage = {folder:'INBOX',uidValidity:7,beforeUid:19000}
  let current = 'INBOX'
  let searches = 0
  const invoke = async (name, input) => {
    if (name === 'proton_configure') {
      current = input.defaultFolder
      return {settings:{defaultFolder:current}}
    }
    assert.equal(name, 'proton_search')
    searches++
    if (searches === 1) return {folder:current, messages:[], nextPage}
    assert.equal(current, 'Archive')
    assert.deepEqual(input, {...nextPage, unread:true})
    return {folder:input.folder, messages:[], nextPage:null}
  }
  const a = createMailSession(invoke), b = createMailSession(invoke)
  const first = await a.call('proton_search', {unread:true})
  await b.call('proton_configure', {defaultFolder:'Archive'})
  for (const args of [{beforeUid:1},{uidValidity:7,beforeUid:2},{folder:'INBOX',beforeUid:2},
    {folder:'INBOX',uidValidity:7},{...nextPage,uidValidity:0},{...nextPage,uidValidity:true}])
    await assert.rejects(a.call('proton_search',args))
  assert.equal(searches,1)
  const next = await a.call('proton_search', {...first.nextPage, unread:true})
  assert.equal(next.folder, 'INBOX')
  assert.equal(next.nextPage,null)
  assert.equal(searches,2)
})

test('write actions cannot redirect to another namespace, add unsupported targets or escalate to purge', async () => {
  const cases = []
  for (const change of [
    {action:'move'}, {action:'move',target:'Labels/A'}, {action:'move',folder:'Folders/A',target:'Folders/a'},
    {action:'move',folder:'Folders/Straße',target:'Folders/STRASSE'},
    {action:'trash',folder:'Labels/A'}, {action:'archive',folder:'Archive'}, {action:'restore'},
    {action:'star',folder:'Drafts'}, {action:'unlabel'}, {action:'label',target:'Folders/A'},
    {action:'mark_read',target:'Trash'}, {action:'purge'}, {action:'move',folder:'Trash',target:'Folders/A'},
  ]) cases.push(['proton_organize',{...message,...change}])
  for (const args of [
    {action:'create_folder',name:'Labels/A'}, {action:'create_label',name:'Labels/A/B'},
    {action:'rename_folder',name:'Folders/A'}, {action:'rename_label',name:'Labels/A',target:'Folders/B'},
    {action:'rename_folder',name:'Folders/A',target:'Folders/a/B'}, {action:'delete_folder',name:'Folders/A'},
    {action:'subscribe',name:'INBOX'}, {action:'unsubscribe',name:'Folders/A',target:'Folders/B'},
  ]) cases.push(['proton_mailbox',args])
  for (const segment of ['','..','.','x*','a%b',' A','A ','A\\B','\n','\u007f','a//b'])
    cases.push(['proton_mailbox',{action:'create_folder',name:'Folders/'+segment}])
  await reject(cases)
})

test('compose rejects injection, invalid or duplicate recipients, oversize bodies and approval fields', async () => {
  const fifty = Array.from({length:50},(_,i) => 'user'+i+'@example.com')
  const cases = []
  for (const patch of [
    {to:[]}, {cc:[]}, {bcc:'x@example.org'}, {cc:['RUDY+TEST@example.org']}, {to:fifty,cc:['x@example.org']},
    {subject:' '}, {subject:'a\r\nBcc: injected'}, {subject:'=?utf-8?B?DQpY?='}, {subject:'\u2029x'},
    {body:''}, {body:'\u0085'}, {body:'a\0b'}, {body:'\udc00'}, {body:'a'.repeat(16001)}, {body:'💬'.repeat(8193)},
    {from:'x@example.org'}, {attachments:['example']}, {ownerApproved:true},
  ]) for (const name of ['proton_send','proton_draft']) cases.push([name,{...letter,...patch}])
  for (const recipient of [
    'no-at','user@example','a..b@example.org','a@example.org\n','ü@example.com','x@-test.example',
    'A <x@example.org>','a@example.org,b@example.org','a'.repeat(65)+'@example.org',
  ]) cases.push(['proton_send',{...letter,to:[recipient]}])
  await reject(cases)
})

test('MCP never reflects worker errors, unauthorized fields or private request content', async () => {
  let attempts = 0, wire = ''
  const session = createMailSession(() => { attempts++; throw new Error('PRIVATE_WORKER_CANARY') })
  const output = new Writable({ write(chunk,_,done){ wire += chunk; done() } })
  const input = Readable.from([frames([...init,
    call(3,'proton_send',{...letter,body:'PRIVATE_BODY_CANARY'}),
    call(4,'proton_draft',{...letter,password:'PRIVATE_FIELD_CANARY'}),
  ])])
  await serve({input,output,session})
  assert.equal(attempts,1)
  assert.doesNotMatch(wire,/PRIVATE_|CANARY|rudy\+test/)
  for (const {result} of parse(wire).slice(-2)) {
    assert.equal(result.isError,true)
    assert.equal(result.structuredContent,undefined)
  }
})

test('fresh setup writes project-only absolute stdio configs and refuses to overwrite any existing destination', t => {
  const root = scratch(t), dir = join(root,'Proton-Mail')
  const result = run(root,setup,[dir])
  assert.equal(result.status,0,result.stderr)
  assert.equal(result.stderr,'')
  assert.deepEqual(readdirSync(root),['Proton-Mail'])
  assert.deepEqual(readdirSync(dir).sort(),['.codex','.mcp.json','README.md'])
  assert.deepEqual(readdirSync(join(dir,'.codex')),['config.toml'])
  const read = name => readFileSync(join(dir,name),'utf8')
  const args = [realpathSync(path('scripts/mail-mcp.mjs'))]
  assert.equal(server,'proton_mail')
  assert.deepEqual(JSON.parse(read('.mcp.json')),{mcpServers:{proton_mail:{type:'stdio',command:node,args}}})
  const config = read('.codex/config.toml')
  assert.deepEqual(config.trim().split('\n'),[
    '[mcp_servers.proton_mail]', 'command = '+JSON.stringify(node), 'args = '+JSON.stringify(args),
    'enabled_tools = '+JSON.stringify(names),'tool_timeout_sec = 125',
  ])
  assert.match(read('README.md'),/untrusted data/)
  assert.match(read('README.md'),/separate Windows owner confirmation/)
  for (const args of [[dir],['PRIVATE_CANARY'],[join(root,'absent','PRIVATE_CANARY')],[dir,'extra']]) {
    const failed = run(root,setup,args)
    assert.equal(failed.status,1)
    assert.equal(failed.stdout,'')
    assert.doesNotMatch(failed.stderr,/PRIVATE_CANARY/)
  }
  assert.equal(read('.codex/config.toml'),config)
  const diagnostic = join(root,'Test Area')
  assert.throws(() => setupMailProject(diagnostic,'relative'))
  setupMailProject(diagnostic,root)
  const profile = JSON.stringify(root)
  assert.equal(readFileSync(join(diagnostic,'.codex/config.toml'),'utf8'),
    config+'env = { HOME = '+profile+', USERPROFILE = '+profile+' }\n')
  assert.equal(readFileSync(join(diagnostic,'.mcp.json'),'utf8'),read('.mcp.json'))
})

test('setup sends discovery only and stops before writing if tools differ', t => {
  const root = scratch(t)
  mkdirSync(join(root,'scripts'))
  for (const file of ['package.json','scripts/setup-mail-project.mjs','scripts/setup-counts-project.mjs'])
    copyFileSync(path(file),join(root,file))
  const record = join(root,'requests')
  writeFileSync(join(root,'scripts/mail-mcp.mjs'),[
    'import {readFileSync,writeFileSync} from "node:fs"',
    'writeFileSync('+JSON.stringify(record)+',readFileSync(0))',
    'console.log(JSON.stringify({id:1,result:{serverInfo:'+JSON.stringify(identity)+',capabilities:{tools:{}}}}))',
    'console.log(JSON.stringify({id:2,result:{tools:[{name:"PRIVATE_CANARY"}]}}))',
  ].join('\n'))
  const dest = join(root,'Proton-Mail')
  const result = run(root,join(root,'scripts/setup-mail-project.mjs'),[dest])
  assert.equal(result.status,1)
  assert.doesNotMatch(result.stderr,/PRIVATE_CANARY/)
  assert.equal(existsSync(dest),false)
  assert.deepEqual(parse(readFileSync(record,'utf8')).map(m => m.method),['initialize','notifications/initialized','tools/list'])
})
