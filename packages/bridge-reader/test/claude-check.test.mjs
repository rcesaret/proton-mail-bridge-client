import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,readdirSync,rmdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const check=fileURLToPath(new URL('../scripts/claude-check.mjs',import.meta.url))

function reject(t,paths,status,expected){
  const cwd=mkdtempSync(join(tmpdir(),'reader-claude-negative-'))
  t.after(()=>rmdirSync(cwd))
  const result=spawnSync(process.execPath,[check,...paths(cwd)],{
    cwd,env:{SystemRoot:process.env.SystemRoot,TMPDIR:cwd,TEMP:cwd,TMP:cwd,APPDATA:cwd},
    windowsHide:true,timeout:15000,encoding:'utf8',
  })
  assert.ifError(result.error)
  assert.equal(result.status,status)
  assert.equal(result.stdout,'')
  assert.equal(result.stderr.trim(),expected)
  assert.deepEqual(readdirSync(cwd),[])
}

test('Claude check requires explicit absolute paths to both components',t=>{
  const usage='Supply absolute paths to the Desktop-managed Claude executable and the Claude Agent SDK directory.'
  for(const paths of [()=>[],cwd=>['claude.exe',cwd],cwd=>[cwd,'sdk'],cwd=>[cwd,cwd,'--unknown'],cwd=>[cwd,'sdk','--counts']]) reject(t,paths,2,usage)
})

test('Claude check fails without falling back to another binary or printing the missing path',t=>{
  reject(t,cwd=>[join(cwd,'private-missing-cli.exe'),cwd],1,'Claude discovery check failed during path validation.')
})
