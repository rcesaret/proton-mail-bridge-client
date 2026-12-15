import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const setup = fileURLToPath(new URL('../scripts/setup-project.mjs', import.meta.url))
const stdio = realpathSync(fileURLToPath(new URL('../src/stdio.mjs', import.meta.url)))
const node = realpathSync(process.execPath)
function run(cwd, ...args) {
  const result = spawnSync(node, [setup, ...args], {cwd, windowsHide:true, timeout:45000, encoding:'utf8'})
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  return result.status
}
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'reader project '))
  t.after(() => rmSync(dir, {recursive:true,force:true,maxRetries:3}))
  return dir
}

test('new project pins the same synthetic metadata server for Claude Desktop Code and Codex', t => {
  const root = workspace(t)
  const path = join(root, 'Reader & QA')
  assert.equal(run(root, path), 0)
  const read = name => readFileSync(join(path, name), 'utf8')
  const args = [stdio, 'metadata']
  assert.deepEqual(readdirSync(path).sort(), ['.codex', '.mcp.json', 'README.md'])
  assert.deepEqual(readdirSync(join(path, '.codex')), ['config.toml'])
  assert.deepEqual(JSON.parse(read('.mcp.json')), {
    mcpServers:{proton_sample:{type:'stdio',command:node,args}},
  })
  assert.deepEqual(read('.codex/config.toml').trim().split(/\r?\n/), [
    '[mcp_servers.proton_sample]',
    'command = ' + JSON.stringify(node),
    'args = ' + JSON.stringify(args),
    'enabled_tools = ["mail_status", "mail_list", "mail_count"]',
  ])
  assert.match(read('README.md'), /Stop unless simulated is true/)
  assert.match(read('README.md'), /metadataChargedThisCall and metadataRemaining/)
  assert.match(read('README.md'), /host may retain tool inputs/)
  const before = read('.mcp.json')
  assert.equal(run(root, path), 1)
  assert.equal(read('.mcp.json'), before)
})

test('invalid or ambiguous destinations leave no files', t => {
  const root = workspace(t)
  for (const args of [[], [''], ['relative'], [join(root,'unused'), 'body']]) {
    assert.equal(run(root, ...args), 1)
  }
  assert.deepEqual(readdirSync(root), [])
})
