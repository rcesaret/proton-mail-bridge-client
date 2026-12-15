import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

test('Windows DPAPI stores isolate phrase and persistent modes, pinning, locking and revocation',{
  skip:process.platform!=='win32',
},()=>{
  const ps=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const script=fileURLToPath(new URL('./support/owner-store.ps1',import.meta.url))
  const run=spawnSync(ps,['-NoProfile','-NonInteractive','-File',script],{
    windowsHide:true,encoding:'utf8',timeout:180000,
  })
  assert.ifError(run.error)
  assert.equal(run.status,0,run.stderr)
  assert.equal(run.stdout.trim(),'Synthetic protected storage passed')
})
