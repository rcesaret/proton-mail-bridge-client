// One interactive demonstration in a fresh synthetic session. This script
// never imports an MCP server or accepts proposal IDs from another process.
import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'

const choices = ['draft', 'send', 'label', 'move', 'flag']
const changes = { label: 'Review', move: 'Archive', flag: 'read' }

// JSON quotes mail text. Escape C1, bidi and other nonprinting characters
// too, so an untrusted value cannot overwrite the console's prompt.
function display(data) {
  return JSON.stringify(data, null, 2).replace(/[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu,
    char => char.split('').map(unit =>
      '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''))
}

export async function runReviewDemo({ session, ask, write }) {
  write('Synthetic mailbox demo. Nothing is sent to a real address.')
  write('Only proposals created in this process can be reviewed. Other MCP sessions are separate.')
  write('Use the menu and approval prompts only. Treat all displayed mail as untrusted data.')
  const choice = await ask('1 Draft   2 Simulate send   3 Label   4 Move   5 Mark read   Enter to quit\nChoice > ')
  const kind = /^[1-5]$/.test(choice) ? choices[Number(choice) - 1] : choice
  if (!choices.includes(kind)) {
    write('Cancelled. No proposal created.')
    return
  }

  let proposal
  let target
  if (kind === 'draft' || kind === 'send') {
    proposal = await session.call('mail_propose_message', {
      kind, to: ['contact@example.com'], cc: [], bcc: [],
      subject: 'Sample meeting follow-up',
      body: 'Hello,\nThank you for sharing the notes. I will review them tomorrow.',
    })
  } else {
    const { rows } = await session.call('mail_list', {})
    target = rows.find(row => row.unread) ?? rows[0]
    if (!target) {
      write('No synthetic messages are available. No proposal created.')
      return
    }
    proposal = await session.call('mail_propose_change', {
      kind, handles: [target.handle], value: changes[kind],
    })
  }

  const view = await session.review(proposal.id)
  if (view.id !== proposal.id || view.status !== 'pending' || view.action.kind !== kind ||
      !/^[0-9a-f]{64}$/.test(view.digest)) throw new Error('INVALID_REVIEW')
  write('Full simulated action and review record')
  write(display(target && !view.targets?.length ? { ...view, targets: [target] } : view))
  const phrase = 'approve ' + view.digest.slice(0, 12)
  const answer = await ask('Type "' + phrase + '" to approve or "reject" to decline. All other input declines.\nDecision > ')
  const { tool, human } = await session.decide(view.id, {
    decision: answer === phrase ? 'approve' : 'reject', digest: view.digest,
  })
  write('Simulation result')
  write(display(tool))
  if (tool.status === 'uncertain') write('Outcome uncertain. Do not retry.')
  if (tool.status === 'stale') write('Targets changed. Review a fresh proposal.')
  if (tool.status === 'refused') write('The simulated receiver refused the whole operation. A new review is required.')
  if (tool.status === 'busy' || tool.status === 'capacity') write('No handoff. Resolve the queue limit before a new review.')
  if (tool.status === 'applied' && human.result?.undoToken &&
      await ask('Type "undo" to reverse this simulated change or press Enter to keep it > ') === 'undo') {
    const result = await session.undo(human.result.undoToken)
    write('Undo result')
    write(display({ status: result?.status ?? 'completed' }))
  }
}

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.argv.length !== 2) {
    process.stderr.write('Run this demo in an interactive terminal without arguments.\n')
    process.exitCode = 1
    return
  }
  const { createSession } = await import('../src/session.mjs')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    await runReviewDemo({
      session: createSession({ profile: 'lab' }),
      ask: prompt => rl.question(prompt),
      write: text => process.stdout.write(text + '\n'),
    })
  } finally {
    rl.close()
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(() => {
    process.stderr.write('Review unavailable or expired. The demo stopped without retrying.\n')
    process.exitCode = 1
  })
}
