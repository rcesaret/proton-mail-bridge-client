import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {existsSync,readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {createMailRequest} from '../scripts/mail-transport.mjs'
import {createMailSession} from '../scripts/mail-mcp.mjs'

if(process.platform==='win32')test('Windows owner grants survive restart, require review, and stop on disable/revoke',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mail-fixture-'))
  writeFileSync(join(root,'synthetic'),'')
  const desc=join(root,'ProtonReader','mail.session')
  const ps=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const python=spawnSync('python.exe',['-I','-S','-B','-c','import sys;print(sys.executable)'],{encoding:'utf8',windowsHide:true})
  assert.equal(python.status,0)
  const args=['-NoProfile','-NonInteractive','-File',fileURLToPath(new URL('./support/mail-fixture.ps1',import.meta.url)),root,python.stdout.trim()]
  let server,closed,errors=''
  t.after(async()=>{
    if(server?.exitCode===null){server.kill();await closed}
    rmSync(root,{recursive:true,force:true,maxRetries:4})
  })
  async function start(){
    server=spawn(ps,[...args,'Start'],{env:{...process.env,PSModulePath:undefined},windowsHide:true,timeout:90000,stdio:['ignore','ignore','pipe']})
    closed=once(server,'close')
    server.stderr.on('data',d=>errors+=d)
    for(let i=0;i<200 && !existsSync(desc) && server.exitCode===null;i++)await wait(100)
    assert.ok(existsSync(desc),errors||'No synthetic descriptor')
  }
  function mode(change){
    const run=spawnSync(ps,[...args,change],{encoding:'utf8',windowsHide:true,timeout:30000})
    assert.equal(run.status,0,run.stderr)
  }
  const session=createMailSession(createMailRequest(()=>readFileSync(desc,'ascii')))
  const status=()=>session.call('proton_settings',{})
  await start()
  const initial=await status()
  assert.equal(initial.settings.markReadOnOpen,false)
  const change=await session.call('proton_configure',{pageSize:7,defaultFolder:'Folders/na\u00efve'})
  assert.equal(change.settings.pageSize,7)
  assert.equal((await session.call('proton_configure',{pageSize:8})).settings?.pageSize,8,errors)
  assert.equal((await session.call('proton_send',{to:['sample@example.invalid'],subject:'test',body:'test'})).status,'not_authorized')
  mode('Disable')
  assert.equal((await closed)[0],0,errors)
  await assert.rejects(status())
  mode('Enable')
  await start()
  for(let i=0;i<13;i++)assert.deepEqual((await status()).settings,{pageSize:8,defaultFolder:'Folders/na\u00efve',markReadOnOpen:false})
  mode('Revoke')
  assert.equal((await closed)[0],0,errors)
  await assert.rejects(status())
  assert.equal(existsSync(join(root,'ProtonReader','inbox.v2')),false)
  assert.equal(errors,'')
})
