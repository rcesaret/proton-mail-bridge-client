// Private child of Check-Bridge.ps1. No MCP import, environment configuration,
// file IO, reuse of credentials or retry. Only the parent may authorize a pin.
import {once} from 'node:events'
import net from 'node:net'
import tls from 'node:tls'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {inspectBridge} from '../src/bridge-connection.mjs'

const host='127.0.0.1'
const check=value=>{if(!value) throw new Error('Check failed')}

async function line(socket){
  let text=''
  for await(const chunk of socket.iterator({destroyOnReturn:false})){
    text+=chunk.toString('latin1')
    check(text.length<=4096)
    if(text.includes('\n')){
      check(/^[\x20-\x7e]+\r\n$/.test(text))
      return text.slice(0,-2)
    }
  }
  check(false)
}

// This first socket has no login path. Collect a *candidate* public leaf
// and keep the exact established four-tuple alive for Windows attribution.
// No application data is sent on the untrusted TLS session.
export async function identify(port,authorize){
  let peer=net.connect({host,port,family:4})
  const timer=setTimeout(()=>peer.destroy(),20000)
  try{
    peer.on('error',()=>{})
    await once(peer,'connect')
    check(peer.remoteAddress===host && peer.localAddress===host && peer.remotePort===port)
    const hello=/^\* OK \[CAPABILITY ([^\]]+)\]/i.exec(await line(peer))
    check(hello && hello[1].toUpperCase().split(' ').includes('STARTTLS'))
    peer.write('A1 STARTTLS\r\n')
    check(/^A1 OK /i.test(await line(peer)))
    peer=tls.connect({socket:peer,minVersion:'TLSv1.2',rejectUnauthorized:false})
    peer.on('error',()=>{})
    await once(peer,'secureConnect')
    const cert=peer.getPeerX509Certificate()
    check(cert && cert.checkIP(host)===host && cert.issuer===cert.subject &&
      cert.verify(cert.publicKey) && cert.validFromDate.getTime()<=Date.now() &&
      Date.now()<cert.validToDate.getTime())
    const local=peer.localPort
    check(Number.isInteger(local) && local>0 && local!==port)
    check(await authorize(local)===true)
    check(!peer.destroyed && !peer.readableEnded && peer.localPort===local &&
      peer.remoteAddress===host && peer.remotePort===port)
    return cert.toString()
  }finally{
    clearTimeout(timer)
    peer.destroy()
  }
}

const stages=new Set(['CONFIG','CONNECT','STARTTLS','TLS','CAPABILITY','CREDENTIALS',
  'LOGIN','STATUS','EXAMINE','UNSELECT','RECHECK','LOGOUT','TIMEOUT'])

// In-process tests pass a disposable loopback listener. The executable's
// parent cannot specify a port, executable, endpoint, command or TLS mode.
export async function runOwnerCheck({port=1143,read,write}){
  let stage='PROBE'
  try{
    const pin=await identify(port,async local=>{
      stage='OWNER'
      write('PEER '+local)
      return await read()==='VERIFIED'
    })
    stage='INPUT'
    write('READY')
    const input=await read()
    if(input==='STOP'){write('STOPPED');return true}
    const options=JSON.parse(input)
    check(options && Object.getPrototypeOf(options)===Object.prototype &&
      Object.keys(options).sort().join(',')==='mailbox,password,username')
    const {mailbox,username,password}=options
    check(typeof mailbox==='string' && typeof username==='string' && typeof password==='string')
    stage='CHECK'
    // Open a different, strictly verified connection. No fallback on error.
    const result=await inspectBridge({port,mode:'starttls',ca:pin,pin,mailbox,
      timeoutMs:20000,countsOnly:true,credentials:()=>({username,password})})
    check(result.readOnly===true && Number.isSafeInteger(result.exists) && result.exists>=0 &&
      Number.isSafeInteger(result.unread) && result.unread>=0 && result.unread<=result.exists)
    write('COUNTS '+result.exists+' '+result.unread)
    return true
  }catch(error){
    write('STOP '+(stage==='CHECK' && stages.has(error?.code)?error.code:stage))
    return false
  }
}

async function main(){
  check(process.argv.length===3 && process.argv[2]==='--owner-pipe' && !process.stdin.isTTY && !process.stdout.isTTY)
  const read=privateInput()
  const timeout=setTimeout(()=>process.exit(2),10*60_000)
  try{
    const success=await runOwnerCheck({read,write:text=>process.stdout.write(text+'\n')})
    if(!success)process.exitCode=1
  }finally{
    clearTimeout(timeout)
    process.stdin.destroy()
  }
}

export function privateInput(){
  const stream=process.stdin.iterator({destroyOnReturn:false})
  return async function read(){
    let buffer=''
    while(buffer.length<4096){
      const {value,done}=await stream.next()
      check(!done)
      buffer+=value.toString('utf8')
      value.fill(0)
      check(buffer.length<=4096)
      if(buffer.includes('\n')){
        check(/^[\x20-\x7e]+\r?\n$/.test(buffer))
        return buffer.replace(/\r?\n$/,'')
      }
    }
    check(false)
  }
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  main().catch(()=>{process.exitCode=2})
}
