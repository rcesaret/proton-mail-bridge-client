import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runReviewDemo } from '../scripts/review.mjs'
import { createReviewQueue, receiptFor } from '../src/review.mjs'

// Exercise the real review queue with a synthetic, observable action sink.
async function demo(choice, reply = 'correct', undo = '') {
  const queue = createReviewQueue()
  const output = [], calls = [], applied = [], reversed = []
  const target = { handle: 'synthetic-1', unread: true, from: 'sender@example.com', subject: 'Fixture\u001b[2J\u202e' }
  let reviewed
  const session = {
    call(name, input) {
      calls.push(name)
      if (name === 'mail_list') return { rows: [target] }
      if (name === 'mail_propose_message') return queue.propose({ ...input, from: 'owner@example.com' })
      assert.equal(name, 'mail_propose_change')
      return queue.propose(input)
    },
    review(id) { reviewed = queue.review(id); return reviewed },
    decide(id, decision) {
      return queue.decide(id, decision, (action, token) => {
        applied.push(action)
        return receiptFor(token, 'accepted', action.handles
          ? { changed: 1, undoToken: 'f'.repeat(48) } : { ordinal: 1 })
      })
    },
    undo(token) { reversed.push(token); return { status: 'undone' } },
  }
  await runReviewDemo({
    session, write: text => output.push(text),
    ask: async prompt => {
      if (prompt.includes('Choice >')) return choice
      if (prompt.includes('Decision >')) {
        assert.equal(applied.length, 0)
        const displayed = JSON.parse(output.at(-1))
        assert.deepEqual(displayed.action, reviewed.action)
        assert.equal(displayed.digest, reviewed.digest)
        if (reviewed.action.handles) assert.deepEqual(displayed.targets, [target])
        const phrase = 'approve ' + reviewed.digest.slice(0, 12)
        assert.ok(prompt.includes(phrase))
        return reply === 'correct' ? phrase : reply
      }
      assert.ok(prompt.includes('"undo"'))
      return undo
    },
  })
  return { calls, applied, reversed, log: output.join('\n') }
}

test('draft and send demo show full proposal before the exact confirmation', async () => {
  for (const [choice, kind] of [['1', 'draft'], ['2', 'send']]) {
    const { calls, applied, log } = await demo(choice)
    assert.deepEqual(calls, ['mail_propose_message'])
    assert.equal(applied[0].kind, kind)
    assert.deepEqual(applied[0].to, ['contact@example.com'])
    assert.match(log, /Nothing is sent/)
    assert.match(log, /Other MCP sessions are separate/)
    assert.match(log, /"applied"/)
  }
})

test('organization demo renders the target safely and asks before undo', async () => {
  for (const [choice, kind, value] of [['3', 'label', 'Review'], ['4', 'move', 'Archive'], ['5', 'flag', 'read']]) {
    const { calls, applied, reversed, log } = await demo(choice, 'correct', 'undo')
    assert.deepEqual(calls, ['mail_list', 'mail_propose_change'])
    assert.deepEqual(applied, [{ kind, handles: ['synthetic-1'], value }])
    assert.deepEqual(reversed, ['f'.repeat(48)])
    assert.doesNotMatch(log, /f{48}|\u001b|\u202e/)
    assert.match(log, /"undone"/)
  }
  assert.deepEqual((await demo('move')).reversed, [])
})

test('blank or incorrect confirmation declines, missing choice cancels', async () => {
  for (const answer of ['', 'approve', 'approve WRONG', 'yes', 'reject']) {
    const { applied, log } = await demo('send', answer)
    assert.deepEqual(applied, [])
    assert.match(log, /"rejected"/)
  }
  assert.deepEqual((await demo('')).calls, [])
  assert.deepEqual((await demo('delete')).calls, [])
})

test('entry point refuses redirected approvals', () => {
  const command = fileURLToPath(new URL('../scripts/review.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [command], { input: '2\napprove\n', encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /interactive terminal/)
  assert.equal(result.stdout, '')
})
