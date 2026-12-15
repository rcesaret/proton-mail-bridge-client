// A separate project for a single aggregate tool. No registration, account
// configuration, session descriptor, trust grant or live call during setup.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const server = 'proton_readonly'
export const tool = 'proton_inbox_counts'
export const identity = { name:'bridge-reader', version:JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version }

// Windows isAbsolute also accepts network shares and drive-relative roots.
export function localAbsolute(path){
  return isAbsolute(path??'') && (process.platform!=='win32' || /^[a-z]:[\\/]/i.test(path))
}

function verify(node, script) {
  const cwd = mkdtempSync(join(tmpdir(),'reader-discovery-'))
  try {
    const input = [
      {id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'counts-setup',version:'1'}}},
      {method:'notifications/initialized'},
      {id:2,method:'tools/list'},
    ].map(msg=>JSON.stringify({jsonrpc:'2.0',...msg})+'\n').join('')
    const env = {HOME:cwd,USERPROFILE:cwd,SystemRoot:process.env.SystemRoot}
    const r = spawnSync(node,[script],{input,cwd,env,windowsHide:true,encoding:'utf8',maxBuffer:16384,timeout:15000})
    assert.equal(r.status,0)
    assert.equal(r.stderr,'')
    const replies = r.stdout.trim().split('\n').map(line=>JSON.parse(line))
    assert.deepEqual(replies.map(m=>m.id),[1,2])
    const [init,list] = replies.map(m=>m.result)
    assert.deepEqual(init.serverInfo,identity)
    assert.deepEqual(init.capabilities,{tools:{}})
    assert.deepEqual(list.tools.map(t=>t.name),[tool])
    assert.deepEqual(list.tools[0].inputSchema,{type:'object',properties:{},additionalProperties:false})
  } finally {
    rmSync(cwd,{recursive:true,force:true,maxRetries:3})
  }
}

const guide = [
  '# Proton Inbox counts',
  '',
  'Use this folder only for an approved live count check. Open it directly in Codex or a fresh Local Code session in Claude Desktop. Review the project and server configuration before accepting any prompts. Leave unrelated tools and connectors unused.',
  '',
  'Start the separate Windows owner session in your own console before making a live call. The client never needs a password or a session file from you. The host or model may retain the two counts and their timestamp. Close the owner session when finished.',
  '',
  '## Test prompt',
  '',
  'Use only the proton_readonly MCP server. Built-in discovery is allowed solely to load proton_inbox_counts. Call proton_inbox_counts exactly once with no arguments. Never use files, shell, web or other connectors. If unavailable or inconsistent, stop and report unavailable without retrying or estimating. Otherwise report the INBOX total, unread count and UTC observation time exactly. State whether the check was read-only and whether it verifies upstream synchronization. Do not infer message contents or account-wide totals.',
  '',
  'The project does not change global settings. Its single server supplies aggregate counts only. Host permissions and unrelated integrations remain under your control.',
  '',
].join('\n')

export function setupCountsProject(dir, diagnosticProfile) {
  assert(localAbsolute(dir) && Number(process.versions.node.split('.')[0])>=24)
  const node = realpathSync(process.execPath)
  const script = fileURLToPath(new URL('./live-counts.mjs',import.meta.url))
  assert(lstatSync(script).isFile())
  const args = [realpathSync(script)]
  verify(node,args[0])
  const claude = {mcpServers:{[server]:{type:'stdio',command:node,args}}}
  const toml = [
    '[mcp_servers.'+server+']',
    'command = '+JSON.stringify(node),
    'args = '+JSON.stringify(args),
    'enabled_tools = '+JSON.stringify([tool]),
  ]
  // The optional native diagnostic uses an isolated Codex home. Only its
  // client process needs the original profile to locate the owner session.
  if(diagnosticProfile!==undefined){
    assert(localAbsolute(diagnosticProfile))
    const path = JSON.stringify(diagnosticProfile)
    toml.push('env = { HOME = '+path+', USERPROFILE = '+path+' }')
  }
  mkdirSync(dir,{mode:0o700})
  mkdirSync(join(dir,'.codex'),{mode:0o700})
  function create(name,data){writeFileSync(join(dir,name),data,{flag:'wx',mode:0o600})}
  create('README.md',guide)
  create(join('.codex','config.toml'),toml.join('\n')+'\n')
  create('.mcp.json',JSON.stringify(claude,null,2)+'\n')
}

if(process.argv[1] && realpathSync(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    assert.equal(process.argv.length,3)
    setupCountsProject(process.argv[2])
    console.log('Created a project for live Inbox counts only. No mailbox query was made.')
  }catch{
    console.error('Setup failed. Verify the counts server, Node 24 or later, and a new absolute folder in an existing parent.')
    process.exitCode=1
  }
}
