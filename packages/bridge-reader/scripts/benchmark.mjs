// Run with node scripts/benchmark.mjs. This comparison uses synthetic headers only.
import assert from 'node:assert/strict'
import {performance} from 'node:perf_hooks'
import {createMetadataIndex} from '../src/analysis.mjs'
import {fixture, message} from '../src/mailbox.mjs'
import {scan} from '../src/scan.mjs'

const warmupBatches = 5
const measuredBatches = 21
const callsPerBatch = 8
const query = 'agenda'
const jsonBytes = rows => rows.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row), 'utf8'), 0)

function measure(operations) {
  const samples = Object.fromEntries(Object.keys(operations).map(name => [name, []]))
  const order = Object.entries(operations)
  for (let batch = 0; batch < warmupBatches + measuredBatches; batch++) {
    for (const [name, operation] of order) {
      const start = performance.now()
      for (let call = 0; call < callsPerBatch; call++) operation()
      const perCall = (performance.now() - start) / callsPerBatch
      if (batch >= warmupBatches) samples[name].push(perCall)
    }
    order.push(order.shift()) // rotate which operation runs first
  }
  return Object.fromEntries(Object.entries(samples).map(([name, values]) => [
    name, Number(values.sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(6)),
  ]))
}

function compare(messages) {
  const box = fixture(Array.from({length: messages}, (_, i) => {
    const uid = i + 1
    return message(uid, uid % 5 === 0 ? {subject: 'Agenda for M\u00e9xico ' + uid} : {})
  }))
  const count = () => scan(box, {}, {mode:'count', limit:250})
  const list = () => scan(box, {}, {mode:'list', limit:250})
  const filtered = () => scan(box, {subjectContains:query}, {mode:'list', limit:250})
  const minimal = count()
  const full = list()
  const hits = filtered()
  for (const result of [minimal, full, hits]) {
    assert.equal(result.coverage.complete, true)
    assert.equal(result.coverage.examined, messages)
  }
  for (const result of [minimal, full]) {
    assert.equal(result.matches.length, messages)
    assert.equal(jsonBytes(result.matches), result.coverage.bytesExamined)
  }
  assert.ok(minimal.matches.every(row => !('from' in row) && !('subject' in row)))
  assert.equal(hits.matches.length, messages / 5)

  const records = full.matches.map(({uid, from, subject, receivedAt, unread, size}) =>
    ({handle:String(uid), from, subject, receivedAt, unread, size}))
  const index = createMetadataIndex({enabled:true})
  try {
    const rebuild = () => { index.clear(); return index.add(records) }
    const lookup = () => index.search(query, {limit:50})
    assert.equal(rebuild(), messages)
    const cached = lookup()
    assert.equal(cached.totalMatches, hits.matches.length)
    assert.deepEqual(cached.rows.map(row => row.handle).sort(), hits.matches.map(row => String(row.uid)).sort())
    const medianMsPerCall = measure({
      countWithoutSender:count, fullList:list, filteredList:filtered,
      repopulateIndexFromListedHeaders:rebuild, repeatedLookup:lookup,
    })
    assert.ok(box.trace.every(operation => operation === 'headers'))
    return {
      messages, completeFixtureScan:full.coverage.complete, matchingMessages:cached.totalMatches,
      indexClaimsCompleteMailbox:cached.complete,
      headerJsonUtf8Bytes:{
        countWithoutSender:minimal.coverage.bytesExamined,
        fullList:full.coverage.bytesExamined,
        indexRecords:jsonBytes(records),
      },
      medianMsPerCall,
    }
  } finally {
    index.close()
  }
}

console.log(JSON.stringify({
  source:'In-memory synthetic fixtures with contiguous UIDs. One in five subjects contains agenda.',
  runtime:process.version, warmupBatches, measuredBatches, callsPerBatch,
  results:[compare(25), compare(250)],
  limitations:[
    'Timing is the median batch mean in milliseconds. JIT, garbage collection and machine load affect results.',
    'Bytes sum UTF-8 JSON objects without array punctuation. They are neither process memory nor network traffic.',
    'This measures local scans, without Bridge, MCP pagination, credentials, message bodies or network latency.',
    'Index rebuild excludes the initial list. Repeated lookup searches already selected senders and subjects linearly.',
    'The search term appears only in subjects here. Equal hits on these fixtures do not establish live mailbox completeness.',
  ],
}, null, 2))
