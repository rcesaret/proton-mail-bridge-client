import {createSession} from './session.mjs'
import {serve} from './protocol.mjs'

// The executable has no live mode, dynamic import, config file or environment
// overrides. No connection is made to any IMAP or SMTP service.
const args=process.argv.slice(2)
if (args.length>2 || (args.length===2 && !(args[0]==='lab' && args[1]==='--index')) ||
    (args.length && !['metadata','text','lab'].includes(args[0]))) {
  process.stderr.write('Expected metadata, text, lab, or lab --index.\n')
  process.exitCode=2
} else {
  const session=createSession({profile:args[0]??'metadata',index:args.length===2})
  try { await serve({session}) }
  catch { process.exitCode=1 }
  finally { session.close() }
}
