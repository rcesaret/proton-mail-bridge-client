import {createSession} from '../src/session.mjs'

const session=createSession({profile:'lab', index:true})
try {
  const run=(name,args={})=>session.call(name,args)
  const {rows}=run('mail_list')
  const {handle,from}=rows[0]
  session.select([handle]) // simulated owner, outside the tool surface
  const {highlights,actions,deadlines}=run('mail_extract',{handle})
  const {total,unread,daily,complete}=run('mail_analyze')
  const {sieve,matches}=run('mail_filter_preview',
    {from,subjectContains:'agenda',label:'Followup',handles:rows.map(row=>row.handle)})
  const message={to:[from],cc:[],bcc:[],subject:'Re: Agenda',body:'I will check the schedule.'}
  const output={
    source:'Synthetic Review folder. No real mail, scheduled tasks or delivery.',
    inventory:{total,unread,complete,daily},
    selected:{subject:rows[0].subject,highlights,actions,deadlines},
    indexSearch:run('mail_history',{query:'México'}).totalMatches,
    filterPreview:{sieve,matched:matches.length,activated:false},
    monitor:run('mail_monitor').status,
    requests:['draft','send'].map(kind=>({kind,status:run('mail_propose_message',{...message,kind}).status})),
    change:run('mail_propose_change',{kind:'label',value:'Review',handles:[handle]}).status,
    outcome:'Nothing applied. Use the separate review demo to test approval and undo.',
  }
  console.log(JSON.stringify(output,null,2))
} finally { session.close() }
