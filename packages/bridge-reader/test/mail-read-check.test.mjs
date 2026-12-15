import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { verifyRead } from '../scripts/mail-read-check.mjs'
import { createMailSession } from '../scripts/mail-mcp.mjs'

const sample = {uidValidity:5, uid:12345, folder:'INBOX', unread:true, from:'PRIVATE', subject:'PRIVATE'}
async function simulate(options={}) {
  const calls=[]
  const session = createMailSession(async (name,args) => {
    calls.push({name,args})
    if (name === 'proton_settings') return {readOnlyOverride:!options.older, settings:{markReadOnOpen:true}}
    if (name === 'proton_folders') return {folders:[{folder:'INBOX',selectable:true}]}
    if (name === 'proton_search') return {uidValidity:5,
      messages:options.empty || (options.lost && args.beforeUid) ? [] : [sample]}
    if (name === 'proton_read') {
      if (options.fail) throw new Error('PRIVATE')
      return {...sample,untrusted:true,text:'PRIVATE',attachments:[],...options.patch}
    }
    throw new Error('Unexpected call')
  })
  const result=await verifyRead(session)
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|12345/)
  assert.ok(calls.every(c=>['proton_settings','proton_folders','proton_search','proton_read'].includes(c.name)))
  return {result,calls}
}

test('optional mail check requires a compatible runtime and never drops readOnly', async()=>{
  const {result,calls}=await simulate()
  assert.deepEqual(result,{ok:true,identityMatched:true,remainsUnread:true,hasInlineText:true})
  assert.equal(calls.length,5)
  assert.equal(calls[3].name,'proton_read')
  assert.deepEqual(calls[3].args,{folder:'INBOX',uidValidity:5,uid:12345,readOnly:true})
  assert.deepEqual(calls[4].args,{folder:'INBOX',uidValidity:5,unread:true,limit:1,beforeUid:12346})
  for (const [opts,stage,n] of [[{older:true},'settings',1],[{empty:true},'no_unread_sample',3],
    [{lost:true},'unread_recheck',5],[{fail:true},'read',4],[{patch:{uidValidity:9}},'read',4],
    [{patch:{untrusted:false}},'read',4],[{patch:{markRead:{}}},'read',4]]) {
    const trial=await simulate(opts)
    assert.deepEqual(trial.result,{ok:false,stage})
    assert.equal(trial.calls.length,n)
  }
})

test('no live diagnostic without the exact single-sample option',()=>{
  const file=fileURLToPath(new URL('../scripts/mail-read-check.mjs',import.meta.url))
  for (const args of [[],['--unknown'],['--one-unread','--all']]) {
    const child=spawnSync(process.execPath,[file,...args],{env:{SystemRoot:process.env.SystemRoot},
      encoding:'utf8',timeout:10000,windowsHide:true})
    assert.equal(child.status,2)
    assert.equal(child.stdout,'')
    assert.match(child.stderr,/No request made/)
  }
})
