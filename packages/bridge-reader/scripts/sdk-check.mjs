// Optional integration check. Use a trusted, installed @modelcontextprotocol/sdk
// directory supplied by the operator. No package downloads or server settings.
import {strict as assert} from 'node:assert'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'

if(process.argv.length!==3) throw new Error('Pass an installed MCP SDK package directory.')
const sdk=resolve(process.argv[2])
const pkg=JSON.parse(readFileSync(resolve(sdk,'package.json'),'utf8'))
assert.equal(pkg.name,'@modelcontextprotocol/sdk')
const load=path=>import(pathToFileURL(resolve(sdk,'dist/esm/client',path)).href)
const {Client}=await load('index.js')
const {StdioClientTransport}=await load('stdio.js')
const executable=fileURLToPath(new URL('../src/stdio.mjs',import.meta.url))

async function connect(args){
  const client=new Client({name:'offline-contract',version:'0.1.0'},{capabilities:{}})
  await client.connect(new StdioClientTransport({command:process.execPath,args:[executable,...args],stderr:'pipe'}))
  return client
}
async function call(client,name,args={}){
  const response=await client.callTool({name,arguments:args})
  assert.ok(!response.isError)
  assert.deepEqual(JSON.parse(response.content[0].text),response.structuredContent)
  return response.structuredContent
}
const clients=[]
try {
  const profiles=[['metadata'],['text'],['lab','--index']]
  for (const args of profiles) clients.push(await connect(args))
  const [metadata,text,lab]=clients
  for (const [i,client] of clients.entries()){
    const {tools}=await client.listTools()
    assert.equal(tools.length,[3,4,11][i])
    assert.ok(tools.every(t=>!/(approve|decide|execute|undo)/.test(t.name)))
    assert.equal((await call(client,'mail_status')).profile,profiles[i][0])
    console.log(profiles[i].join(' '),tools.length,'tools')
  }
  const h=(await call(text,'mail_list')).rows[0].handle
  assert.ok((await text.callTool({name:'mail_read_text',arguments:{handle:h}})).isError)
  assert.ok((await lab.callTool({name:'mail_read_text',arguments:{handle:h}})).isError)
  const {rows}=await call(lab,'mail_list')
  const {handle,from}=rows[0]
  assert.equal((await call(lab,'mail_count')).total,6)
  assert.equal((await call(lab,'mail_analyze')).unread,4)
  assert.equal((await call(lab,'mail_history',{query:'México'})).totalMatches,1)
  assert.ok((await lab.callTool({name:'mail_extract',arguments:{handle}})).isError)
  assert.equal((await call(lab,'mail_monitor')).status,'baseline')
  assert.equal((await call(lab,'mail_filter_preview',{
    from,subjectContains:'agenda',label:'Followup',handles:[handle]})).matches.length,1)
  const proposal=await call(lab,'mail_propose_message',{
    kind:'send',to:[from],cc:[],bcc:[],subject:'Test',body:'Synthetic message.'})
  assert.equal(proposal.status,'pending')
  assert.equal((await call(lab,'mail_propose_change',{kind:'label',handles:[handle],value:'Review'})).status,'pending')
  await assert.rejects(lab.callTool({name:'mail_approve',arguments:{id:proposal.id}}))
  await assert.rejects(metadata.callTool({name:'mail_read_text',arguments:{handle:h}}))
  console.log('MCP SDK '+pkg.version+': three isolated stdio sessions passed. No approvals or delivery.')
} finally {
  await Promise.allSettled(clients.map(c=>c.close()))
}
