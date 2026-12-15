// Optional end-to-end check. Emit only success indicators, never mail, IDs or errors.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createMailSession } from './mail-mcp.mjs'

const requireMatch = ok => { if (!ok) throw new Error('Check failed') }

export async function verifyRead(session) {
  let stage = 'settings'
  try {
    const info = await session.call('proton_settings', {})
    requireMatch(info.readOnlyOverride === true)
    stage = 'folders'
    const listed = await session.call('proton_folders', {})
    requireMatch(listed.folders.some(m => m.folder === 'INBOX' && m.selectable === true))
    stage = 'search'
    const search = await session.call('proton_search', {folder:'INBOX', unread:true, limit:1})
    if (!search.messages.length) return {ok:false, stage:'no_unread_sample'}
    const [m] = search.messages
    requireMatch(search.messages.length === 1 && m.unread === true && m.folder === 'INBOX' &&
      m.uidValidity === search.uidValidity && Number.isSafeInteger(m.uid) && m.uid > 0 && m.uid < 0xffffffff)
    stage = 'read'
    const id = {folder:m.folder, uidValidity:m.uidValidity, uid:m.uid}
    const read = await session.call('proton_read', {...id, readOnly:true})
    requireMatch(read.untrusted === true && read.unread === true && !Object.hasOwn(read,'markRead') &&
      read.folder === id.folder && read.uid === id.uid && read.uidValidity === id.uidValidity &&
      typeof read.from === 'string' && typeof read.subject === 'string' &&
      read.from === m.from && read.subject === m.subject &&
      typeof read.text === 'string' && Array.isArray(read.attachments))
    stage = 'unread_recheck'
    const after = await session.call('proton_search', {
      folder:id.folder, uidValidity:id.uidValidity, unread:true, limit:1, beforeUid:id.uid+1,
    })
    const [same] = after.messages
    requireMatch(after.uidValidity === id.uidValidity && same?.uid === id.uid && same.unread === true &&
      same.folder === id.folder && same.uidValidity === id.uidValidity)
    return {ok:true, identityMatched:true, remainsUnread:true, hasInlineText:read.text.length>0}
  } catch { return {ok:false, stage} }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3 || process.argv[2] !== '--one-unread') {
    console.error('Use --one-unread for a single private read-only sample. No request made.')
    process.exitCode=2
  } else {
    const result = await verifyRead(createMailSession())
    console.log(JSON.stringify(result))
    if (!result.ok) process.exitCode=1
  }
}
