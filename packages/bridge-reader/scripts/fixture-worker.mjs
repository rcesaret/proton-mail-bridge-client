// Only the synthetic scenario launcher supplies a parent IPC channel.
// The agent sees *only* the MCP byte streams. The parent simulates the owner.
import { createSession } from '../src/session.mjs'
import { fixture, message, samples } from '../src/mailbox.mjs'
import { serve } from '../src/protocol.mjs'
import { simulateDelivery } from '../src/delivery.mjs'

if (!process.send || process.argv.length!==3) throw new Error('Use the offline scenario launcher')
const box=fixture([
  ...samples(),
  message(72,{receivedAt:'2026-01-16T17:00:00Z',from:'editor@example.org',
    subject:'Confirm the meeting',text:'Please confirm the meeting by Friday.\nDeadline: January 23, 2026.'}),
  message(73,{receivedAt:'2026-01-08T17:00:00Z',subject:'Prior week'}),
  message(74,{receivedAt:'2026-01-09T17:00:00Z',subject:'Prior week follow-up'}),
  message(80,{folder:'Copied label',subject:'Confirm the meeting'}),
])
const lab=createSession({profile:'lab',index:true,box,ownerChannel:true})
const dir=process.argv[2]
async function owner({op,ids,id,digest,choice,outcome}){
  if(op==='select') return lab.select(ids)
  if(op==='review') return lab.review(id)
  if(op==='decide'){
    const {human}=await lab.decide(id,{decision:choice,digest},(action,token)=>simulateDelivery(dir,action,outcome,token))
    return {status:human.status,result:human.result}
  }
  if(op==='summary') return {drafts:box.drafts.length,accepted:box.outbox.length,
    labelled:box.selected().filter(row=>row.labels.includes('Review')).length}
  throw new Error('Unexpected operation')
}
process.on('message',async frame=>{
  try { process.send({result:await owner(frame)}) }
  catch { process.send({denied:true}) }
})
process.on('disconnect',()=>{lab.close(); process.stdin.destroy()})
try { await serve({session:lab}) }
finally { lab.close(); if(process.connected) process.disconnect() }
