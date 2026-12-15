import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {fixture,message} from '../src/mailbox.mjs'
import {createSession} from '../src/session.mjs'

// [language, outstanding request to recipient, time limit on any active obligation, text].
// This is a synthetic regression set. Use a fresh blinded set for generalization claims.
const cases=JSON.parse(readFileSync(new URL('support/triage-cases.json',import.meta.url),'utf8'))
test('bilingual triage preserves quotes and measures false positives and misses', t=>{
  assert.equal(cases.length,40)
  const scores={actions:{tp:0,fp:0,tn:0,fn:0},deadlines:{tp:0,fp:0,tn:0,fn:0}}
  let excerpts=0
  for(let start=0;start<cases.length;start+=5){
    const batch=cases.slice(start,start+5)
    const box=fixture(batch.map(([,,,text],i)=>message(i+1,{text})))
    const s=createSession({profile:'lab',ownerChannel:true,box})
    try{
      const handles=s.call('mail_list').rows.reverse().map(r=>r.handle)
      s.select(handles)
      for(const [i,handle] of handles.entries()){
        const [,request,deadline,text]=batch[i]
        const evidence=s.call('mail_extract',{handle})
        assert.equal(evidence.handle,handle)
        assert.ok(evidence.untrusted)
        for(const {start,end,quote} of [...evidence.highlights,...evidence.actions,...evidence.deadlines]){
          assert.equal(text.slice(start,end),quote)
          excerpts++
        }
        for(const [name,expected] of [['actions',request],['deadlines',deadline]]){
          const predicted=evidence[name].length>0
          const key=expected?(predicted?'tp':'fn'):(predicted?'fp':'tn')
          scores[name][key]++
        }
      }
      assert.equal(s.call('mail_status').bodyReadsRemaining,0)
    } finally {s.close()}
  }
  t.diagnostic(JSON.stringify({excerpts,scores}))
  assert.ok(excerpts>=40)
  assert.ok(scores.actions.tp>=10 && scores.actions.fp<=1)
  assert.ok(scores.deadlines.tp>=16 && scores.deadlines.fp<=2)
})
