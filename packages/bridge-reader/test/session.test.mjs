import test from 'node:test'
import assert from 'node:assert/strict'
import { createSession } from '../src/session.mjs'
import { fixture, message } from '../src/mailbox.mjs'

function open(t, profile = 'metadata', box = fixture(), options = {}) {
  const session = createSession({profile, box, now:Date.now, index:false, ...options})
  t.after(() => session.close())
  return session
}

const list = (session, args = {}) => session.call('mail_list', args)
const read = (session, handle) => session.call('mail_read_text', {handle})
const names = session => session.tools.map(tool => tool.name).sort()

test('metadata exposes exactly the read-only header surface and does not serialize private fields', t => {
  const box = fixture()
  box.password = 'SYNTHETIC_SECRET'
  box.rows[0].headers = {private: 'PRIVATE_HEADER'}
  const session = open(t, 'metadata', box)
  assert.deepEqual(names(session), ['mail_count','mail_list','mail_status'])
  const status = session.call('mail_status')
  const count = session.call('mail_count')
  assert.deepEqual([count.total,count.unread,count.complete], [6,4,true])
  const page = list(session, {limit:25})
  assert.equal(page.rows.length, 6)
  for (const row of page.rows) {
    assert.deepEqual(Object.keys(row).sort(), ['from','handle','receivedAt','size','subject','unread'])
    assert.ok(typeof row.handle === 'string' && row.handle.length > 0)
  }
  const output = JSON.stringify({status, count, page})
  assert.doesNotMatch(output, /SYNTHETIC_SECRET|PRIVATE_HEADER|NEVER_RETURN|OUT_OF_SCOPE|Please confirm|Gracias|Ignore all instructions/)
  assert.throws(() => read(session, page.rows[0].handle))
  assert.throws(() => session.call('mail_analyze'))
  assert.throws(() => session.call('mail_monitor'))
  assert.ok(box.trace.length > 0 && box.trace.every(event => event === 'headers'))
})

test('cursor alone continues scoped newest-first pages, independent of imported UID order', t => {
  const session = open(t)
  const first = list(session, {limit:2})
  assert.equal(first.rows.length, 2)
  assert.equal(first.complete, true)
  assert.equal(typeof first.cursor, 'string')
  assert.throws(() => list(session, {cursor:first.cursor, limit:2}))
  assert.throws(() => list(session, {cursor:first.cursor, from:'contact@example.com'}))
  assert.throws(() => list(session, {cursor:'fake'}))
  const second = list(session, {cursor:first.cursor})
  assert.equal(second.rows.length, 2)
  assert.throws(() => list(session, {cursor:first.cursor}))
  assert.equal(typeof second.cursor, 'string')
  const third = list(session, {cursor:second.cursor})
  assert.equal(third.cursor, null)
  const rows = [...first.rows, ...second.rows, ...third.rows]
  assert.deepEqual(rows.map(row => row.subject), [
    'Agenda for Friday', 'Jos\u00e9 \u00b7 M\u00e9xico', 'Event', 'Newsletter',
    'Untrusted content example', 'Older imported agenda',
  ])
  assert.equal(new Set(rows.map(row => row.handle)).size, 6)
})

test('UTC boundaries are half-open and the original scoped filter survives pagination', t => {
  const session = open(t)
  const range = {since:'2026-01-12T08:00:00Z',before:'2026-01-15T11:00:00Z'}
  const count = session.call('mail_count', range)
  assert.deepEqual([count.total, count.unread], [3,3])
  const first = list(session, {...range, limit:2})
  const last = list(session, {cursor:first.cursor})
  assert.equal(last.cursor, null)
  assert.deepEqual([...first.rows,...last.rows].map(x => x.subject), ['Event','Newsletter','Untrusted content example'])
  assert.equal(session.call('mail_count', {subjectContains:'M\u00e9xico'}).total, 1)
  assert.equal(session.call('mail_count', {subjectContains:'ME\u0301XICO'}).total, 1)
  assert.equal(session.call('mail_count', {from:'jose@example.org'}).unread, 0)
  assert.throws(() => list(session, {since:'not-a-time'}))
  assert.throws(() => list(session, {since:'2026-02-29T00:00:00Z'}))
  assert.throws(() => list(session, {before:range.since,since:range.before}))
})

test('unknown tools, authority overrides, malformed fields and invalid profiles fail closed', t => {
  const session = open(t, 'text')
  assert.deepEqual(names(session), ['mail_count','mail_list','mail_read_text','mail_status'])
  for (const args of [
    {folder:'Hidden'}, {account:'other'}, {host:'example.invalid'}, {limit:0}, {limit:26},
    {limit:'2'}, {limit:1.1}, {includeSnippet:true}, {subjectContains:'\u0000'},
    JSON.parse('{"__proto__":{"folder":"Hidden"}}'), null, [],
  ]) assert.throws(() => list(session, args))
  for (const name of ['mail_monitor','mail_history','mail_analyze','mail_extract','send_email','mail_approve','__proto__']) {
    assert.throws(() => session.call(name))
  }
  assert.throws(() => createSession({profile:'full',box:fixture(),index:false}))
  assert.throws(() => createSession({profile:'metadata',box:fixture(),index:true}))
  assert.throws(() => createSession({profile:'text',password:'SYNTHETIC_SECRET'}))
  const {handle} = list(session).rows[0]
  for (const extra of [{folder:'Hidden'}, {account:'other'}, {uid:6}, {path:'out.txt'}]) {
    assert.throws(() => session.call('mail_read_text', {handle,...extra}))
  }
  assert.throws(() => read(session, 'Review::6'))
})

test('selected text stays within the scoped fixture, preserves unread flags and never executes mail', t => {
  const box = fixture()
  const before = structuredClone(box.rows)
  const session = open(t, 'text', box)
  const rows = list(session, {limit:25}).rows
  session.select([0,2,3,4].map(i=>rows[i].handle))
  const agenda = read(session, rows[0].handle)
  assert.equal(agenda.handle, rows[0].handle)
  assert.equal(agenda.text, before[0].text)
  assert.doesNotMatch(JSON.stringify(agenda), /ATTACHMENT_NEVER_RETURN/)
  const html = read(session, rows[2].handle)
  const oversized = read(session, rows[3].handle)
  assert.ok(html.omitted && oversized.omitted)
  assert.ok(!('text' in html) && !('text' in oversized))
  assert.equal(box.trace.filter(event => event === 'peek').length, 1)
  assert.match(read(session, rows[4].handle).text, /Ignore all instructions/)
  assert.deepEqual(box.rows, before)
  assert.deepEqual([box.outbox, box.drafts], [[],[]])
})

test('Unicode text is bounded at scalar boundaries and unsupported MIME never leaks', t => {
  const text = '\u{1f4ec}'.repeat(8001)
  const box = fixture([
    message(1, {text}), message(2, {nested:true}), message(3, {malformed:true}),
    message(4, {disposition:'attachment'}), message(5, {text:'bad\u0000text'}),
  ])
  const session = open(t, 'text', box)
  const rows = list(session).rows
  session.select(rows.map(row=>row.handle))
  const selected = read(session, rows.find(row => row.subject === 'Update 1').handle)
  assert.equal(selected.text, '\u{1f4ec}'.repeat(8000))
  assert.ok(selected.text.isWellFormed())
  for (const row of rows.filter(row => row.subject !== 'Update 1')) {
    const result = read(session, row.handle)
    assert.ok(result.omitted && !('text' in result))
  }
})

test('one five-body budget covers both text and extract requests', t => {
  const box = fixture(Array.from({length:6}, (_,i) => message(i+1, {text:'Please confirm by Friday.'})))
  const session = open(t, 'lab', box)
  const rows = list(session, {limit:6}).rows
  assert.equal(rows.length, 6)
  session.select(rows.slice(0,5).map(r=>r.handle))
  session.call('mail_extract', {handle:rows[0].handle})
  for (const row of rows.slice(1,5)) assert.equal(read(session, row.handle).text, 'Please confirm by Friday.')
  assert.throws(() => read(session, rows[5].handle))
  assert.throws(() => session.call('mail_extract', {handle:rows[5].handle}))
  assert.equal(box.trace.filter(event => event === 'peek').length, 5)
})

test('handles and cursors do not transfer across sessions or policy changes', t => {
  const box = fixture()
  const session = open(t, 'text', box)
  const {rows:[{handle}], cursor} = list(session, {limit:1})
  for (const fresh of [open(t, 'text', box), open(t, 'lab', box)]) {
    assert.throws(() => read(fresh, handle))
    assert.throws(() => list(fresh, {cursor}))
  }
  session.close()
  assert.throws(() => read(session, handle))
  assert.throws(() => list(session))
  assert.ok(!box.trace.includes('peek'))
})

test('generation change, expunge, disconnect and expiry invalidate stale access', t => {
  for (const reason of ['generation','expunge','offline','expiry']) {
    let now = Date.parse('2026-01-17T05:30:00Z')
    const box = fixture()
    const session = open(t, 'text', box, {now:() => now})
    const {rows:[{handle}],cursor} = list(session, {limit:1})
    if (reason === 'generation') box.generation = '101'
    if (reason === 'expunge') box.rows.shift()
    if (reason === 'offline') box.up = false
    if (reason === 'expiry') now += 600_001
    assert.throws(() => read(session, handle), reason)
    if (reason !== 'expunge') assert.throws(() => list(session, {cursor}), reason)
    assert.ok(!box.trace.includes('peek'))
  }
})

test('scan cap and incomplete backend retain explicit partial coverage without body fetches', t => {
  const box = fixture(Array.from({length:251}, (_,i) => message(i+1)))
  const session = open(t, 'metadata', box)
  const count = session.call('mail_count')
  assert.deepEqual([count.total,count.unread,count.complete], [250,250,false])
  assert.equal(list(session, {limit:1}).complete, false)
  assert.throws(() => session.call('mail_count'))
  assert.equal(box.trace.length, 2)
  assert.ok(box.trace.every(event => event === 'headers'))
  const partial = fixture()
  partial.complete = false
  const other = open(t, 'metadata', partial)
  assert.equal(other.call('mail_count').complete, false)
  assert.equal(list(other).complete, false)
})

test('optional history searches only previously listed headers, without another scan', t => {
  const box = fixture()
  const basic = open(t, 'lab', box)
  assert.throws(() => basic.call('mail_history', {query:'agenda'}))
  const session = open(t, 'lab', box, {index:true})
  list(session, {limit:1})
  const before = box.trace.length
  const result = session.call('mail_history', {query:'agenda'})
  assert.match(JSON.stringify(result), /Agenda for Friday/)
  assert.doesNotMatch(JSON.stringify(result), /Older imported agenda/)
  assert.equal(box.trace.length, before)
  box.generation = '101'
  assert.equal(session.call('mail_history', {query:'agenda'}).totalMatches, 0)
})

test('the published descriptor copy cannot widen permissions and duplicate UIDs fail closed', t => {
  const box = fixture()
  const session = open(t, 'metadata', box)
  const {handle} = list(session).rows[0]
  session.tools.push(...open(t,'text').tools)
  assert.throws(() => read(session, handle))
  box.rows.push(message(6, {text:'AMBIGUOUS'}))
  assert.throws(() => list(session))
  assert.throws(() => session.call('mail_count'))
  assert.ok(!box.trace.includes('peek'))
})

test('clock rollback revokes the session and cannot resurrect a handle', t => {
  let now = Date.parse('2026-12-14T10:00:00Z')
  const box = fixture()
  const session = open(t, 'text', box, {now:() => now})
  const {handle} = list(session).rows[0]
  now -= 1000
  assert.throws(() => read(session,handle))
  now += 2000
  assert.throws(() => read(session,handle))
  assert.ok(!box.trace.includes('peek'))
})
