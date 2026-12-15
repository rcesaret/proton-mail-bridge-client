import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync, readdirSync, rmdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const check=fileURLToPath(new URL('../scripts/codex-check.mjs',import.meta.url))

function reject(t,absolute,status,message){
  const cwd=mkdtempSync(join(tmpdir(),'reader-negative-'))
  t.after(()=>rmdirSync(cwd))
  const name='PRIVATE_MISSING_CLIENT.exe'
  const result=spawnSync(process.execPath,[check,absolute?join(cwd,name):name],{
    cwd,env:{SystemRoot:process.env.SystemRoot,TMPDIR:cwd,TEMP:cwd,TMP:cwd},
    windowsHide:true,timeout:45000,encoding:'utf8'
  })
  assert.ifError(result.error)
  assert.equal(result.status,status)
  assert.equal(result.stdout,'')
  assert.equal(result.stderr.trim(),message)
  assert.deepEqual(readdirSync(cwd),[])
}

test('native check rejects relative executables before creating a project',t=>{
  reject(t,false,2,'Supply the absolute path to a trusted Codex executable.')
})

test('native check redacts a missing executable and removes the temporary home',t=>{
  reject(t,true,1,'Codex native check failed during app-server launch. No host configuration was installed.')
})
