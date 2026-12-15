import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {X509Certificate} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {startFixture} from './support/imap-fixture.mjs'

test('stdlib STARTTLS and pin validation run before authentication on a disposable Bridge',async t=>{
  const {port,cert,state}=await startFixture(t,{inspection:{plainGreeting:true,countsOnly:true,mailbox:'INBOX'}})
  const leaf=new X509Certificate(cert)
  const py=String.raw`
import imaplib, os, sys
from unittest.mock import patch
sys.path.insert(0,os.getcwd())
import mail_worker as w
port=int(sys.argv[1])
assert port not in (1143,1025)
real=imaplib.IMAP4
verify=w.check_peer
def local(host,requested,timeout):
    assert (host,requested)==('127.0.0.1',1143)
    return real(host,port,timeout=timeout)
def check(sock,digest,requested):
    assert requested==1143
    verify(sock,digest,port)
with patch.object(w.imaplib,'IMAP4',local),patch.object(w,'check_peer',check):
    identity={'username':'fixture@example.invalid','password':'synthetic-only','pin':'0'*64}
    try:
        with w.connection(identity):
            raise AssertionError('Wrong pin accepted')
    except ValueError:
        pass
    identity['pin']=sys.argv[2]
    result=w.execute('proton_inbox_counts',{},w.DEFAULTS,identity,lambda *_: False)
    assert result['total']==2 and result['unread']==1 and result['readOnly']
    print('OK')
`
  const exe=process.platform==='win32'?'python.exe':'python3'
  const proc=spawn(exe,['-I','-S','-B','-c',py,String(port),leaf.fingerprint256.replaceAll(':','').toLowerCase()],{
    cwd:fileURLToPath(new URL('../scripts/',import.meta.url)),windowsHide:true,timeout:20000
  })
  let out='',err=''
  proc.stdout.on('data',chunk=>out+=chunk)
  proc.stderr.on('data',chunk=>err+=chunk)
  proc.stdin.end('TRUSTED\n')
  const [status]=await once(proc,'close')
  assert.equal(status,0,err)
  assert.deepEqual(out.trim().split(/\r?\n/),['CERT '+leaf.raw.toString('base64'),'OK'])
  assert.equal(state.authAttempts,1)
  assert.equal(state.logins,1)
  assert.equal(state.commands.at(-1),'LOGOUT')
  assert.ok(state.commands.includes('EXAMINE "INBOX"'))
  assert.ok(!state.commands.some(x=>/^(SELECT|UID|FETCH|APPEND|STORE|CLOSE|EXPUNGE)\b/.test(x)))
})
