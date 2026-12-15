import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'

const cwd=fileURLToPath(new URL('../',import.meta.url))
const windows=process.platform==='win32'
test('the per-user installation checks every reviewed worker and bootstrap hash',()=>{
  const read=name=>readFileSync(join(cwd,'scripts',name),'utf8').replaceAll('\r\n','\n')
  const launcher=read('Mail-Access.ps1')
  for(const name of ['Check-Bridge.ps1','OwnerStore.ps1','Mail-Broker.ps1','Mail-Consent.ps1',
    'mail_actions.py','mail_common.py','mail_read.py','mail_compose.py','mail_worker.py']){
    const hash=createHash('sha256').update(read(name)).digest('hex')
    assert.ok(launcher.includes("'"+name+"' = '"+hash+"'"),name)
  }
})

test('isolated Python mail behavior, no site packages or network',()=>{
  const run=spawnSync(windows?'python.exe':'python3',['-I','-S','-B','-m','unittest','discover','-s','test/support','-p','test_mail_*.py'],
    {cwd,encoding:'utf8',windowsHide:true,timeout:60000})
  assert.ifError(run.error)
  assert.equal(run.status,0,run.stderr)
  assert.match(run.stderr,/Ran [1-9]\d+ tests/)
  assert.match(run.stderr,/\bOK\b/)
})

if(windows)for(const file of ['consent','mail-install']){
  test('offline Windows checks for '+file,()=>{
    const ps=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
    const run=spawnSync(ps,['-NoProfile','-STA','-NonInteractive','-File',join(cwd,'test/support',file+'.ps1')],
      {cwd,encoding:'utf8',env:{...process.env,PSModulePath:undefined},windowsHide:true,timeout:45000})
    assert.ifError(run.error)
    assert.equal(run.status,0,run.stderr)
  })
}
