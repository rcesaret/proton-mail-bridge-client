// Child of Check-Bridge.ps1 -AgentSession. Pin for one Windows user and
// grant only fresh aggregate INBOX counts. Never accept an IMAP command.
import {randomBytes,timingSafeEqual,X509Certificate} from 'node:crypto'
import {lstatSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs'
import net from 'node:net'
import {homedir} from 'node:os'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {identify,privateInput} from './owner-counts.mjs'
import {inspectBridge} from '../src/bridge-connection.mjs'

const host='127.0.0.1'
const check=value=>{if(!value) throw new Error('Session refused')}
const valid=n=>Number.isSafeInteger(n) && n>=0 && n<=0xffffffff
const life=25*60*1000, maxReads=12

// Only recover an expired, recognizable descriptor. Never follow links or
// overwrite a live session. Interrupting the console may leave an expired file.
function publish(file,data){
  const stat=lstatSync(file,{throwIfNoEntry:false})
  if(stat){
    check(stat.isFile() && !stat.isSymbolicLink() && stat.nlink===1 && stat.size<=256)
    const old=JSON.parse(readFileSync(file,'utf8'))
    check(Object.keys(old).sort().join(',')==='expiresAt,port,token' &&
      Number.isInteger(old.port) && old.port>=1024 && old.port<=65535 &&
      /^[a-f0-9]{64}$/.test(old.token) && Number.isSafeInteger(old.expiresAt) && old.expiresAt<=Date.now())
    unlinkSync(file)
  }
  writeFileSync(file,data,{flag:'wx',mode:0o600})
}

// Directory must be provisioned first with the Windows owner-only ACL.
// One ephemeral local capability per session. No counts written to disk.
export async function openCounts({directory,collect,ttl=life,limit=maxReads}){
  check(Number.isInteger(ttl) && ttl>0 && ttl<=life && Number.isInteger(limit) && limit>0 && limit<=maxReads)
  const folder=lstatSync(directory)
  check(folder.isDirectory() && !folder.isSymbolicLink())
  const file=join(directory,'session.v1')
  const token=randomBytes(32).toString('hex')
  const expected=Buffer.from('COUNTS '+token+'\n')
  const deadline=performance.now()+ttl, expiresAt=Date.now()+ttl
  let active=true,busy=false,left=limit,timeout,written,done
  const closed=new Promise(resolve=>{done=resolve})
  const connections=new Set()
  function fresh(){return active && Date.now()<expiresAt && performance.now()<deadline}
  function stop(reason='CLOSED'){
    if(!active)return
    active=false
    clearTimeout(timeout)
    server.close()
    for(const socket of connections)socket.destroy()
    try{
      const stat=lstatSync(file,{throwIfNoEntry:false})
      if(written && stat?.isFile() && stat.nlink===1 && stat.size===written.length &&
        readFileSync(file,'utf8')===written)unlinkSync(file)
    }catch{reason='CLEANUP'}
    done(reason)
  }
  const server=net.createServer(socket=>{
    socket.on('error',()=>socket.destroy())
    if(!fresh() || left===0 || connections.size>=8 || socket.remoteAddress!==host ||
       socket.localAddress!==host)return socket.destroy()
    connections.add(socket)
    socket.once('close',()=>connections.delete(socket))
    socket.setTimeout(3000,()=>socket.destroy())
    const request=Buffer.alloc(expected.length)
    let n=0
    socket.on('data',chunk=>{
      if(chunk.length>request.length-n)return socket.destroy()
      n+=chunk.copy(request,n)
      if(n<expected.length)return
      if(!timingSafeEqual(request,expected) || busy || !fresh() || left===0)return socket.destroy()
      request.fill(0)
      busy=true
      left--
      socket.setTimeout(23000)
      handle().catch(()=>stop('CHECK'))
    })
    async function handle(){
      try{
        const {readOnly,exists,unread}=await collect(fresh)
        check(readOnly===true && valid(exists) && valid(unread) && unread<=exists)
        if(!fresh())return stop('EXPIRED')
        if(!socket.destroyed)await new Promise(resolve=>{
          socket.once('close',resolve)
          socket.end('COUNTS '+exists+' '+unread+' '+Date.now()+'\n',resolve)
        })
        if(!left)stop('LIMIT')
      }catch(error){
        const reason=['CONNECT','STARTTLS','TLS','CAPABILITY','CREDENTIALS','LOGIN','STATUS',
          'EXAMINE','UNSELECT','RECHECK','LOGOUT','TIMEOUT'].includes(error?.code)?error.code:'CHECK'
        stop(reason)
      }finally{busy=false}
    }
  })
  try{
    await new Promise((ok,fail)=>{
      server.once('error',fail)
      server.listen({host,port:0,exclusive:true},ok)
    })
    server.on('error',()=>stop('LOCAL'))
    const {port,address}=server.address()
    check(port>=1024 && address===host && fresh())
    const data=JSON.stringify({port,token,expiresAt})
    publish(file,data)
    written=data
    timeout=setTimeout(()=>stop('EXPIRED'),ttl)
    return {closed,stop}
  }catch{stop('LOCAL');throw new Error('Local session unavailable')}
}

export async function ownerSession({port=1143,directory,read,write}){
  let stage='PROBE',session
  try{
    const pin=await identify(port,async local=>{
      stage='OWNER'
      write('PEER '+local)
      return await read()==='VERIFIED'
    })
    stage='INPUT'
    const digest=new X509Certificate(pin).fingerprint256.replaceAll(':','').toLowerCase()
    write('READY '+digest)
    const input=await read()
    if(input==='STOP'){write('STOPPED');return true}
    const data=JSON.parse(input)
    check(data && Object.getPrototypeOf(data)===Object.prototype &&
      Object.keys(data).sort().join(',')==='password,username')
    const {username,password}=data
    check(typeof username==='string' && typeof password==='string')
    stage='CHECK'
    const collect=(allowed=()=>true)=>inspectBridge({port,mode:'starttls',ca:pin,pin,mailbox:'INBOX',
      timeoutMs:20000,countsOnly:true,credentials:()=>{check(allowed());return {username,password}}})
    // Confirm the proposed login before the parent stores anything.
    const result=await collect()
    check(result.readOnly===true && valid(result.exists) && valid(result.unread) && result.unread<=result.exists)
    write('VALIDATED')
    stage='ENABLE'
    const next=await read()
    if(next==='FINISH'){write('FINISHED');return true}
    check(next==='ENABLE')
    stage='LOCAL'
    session=await openCounts({directory,collect})
    write('RUNNING')
    await Promise.race([session.closed,read().then(()=> 'CLOSED',()=> 'CLOSED')])
    session.stop()
    const outcome=await session.closed
    if(['CLOSED','EXPIRED','LIMIT'].includes(outcome)){
      write('ENDED '+outcome)
      return true
    }
    stage=outcome
    throw new Error('Stopped')
  }catch(e){
    const code=stage==='CHECK' && ['CONNECT','STARTTLS','TLS','CAPABILITY','CREDENTIALS','LOGIN',
      'STATUS','EXAMINE','UNSELECT','RECHECK','LOGOUT','TIMEOUT'].includes(e?.code)?e.code:stage
    write('STOP '+code)
    return false
  }finally{session?.stop()}
}

async function main(){
  check(process.platform==='win32' && process.argv.length===3 && process.argv[2]==='--owner-pipe' &&
    !process.stdin.isTTY && !process.stdout.isTTY)
  const guard=setTimeout(()=>process.exit(2),10*60*1000)
  try{
    const ok=await ownerSession({directory:join(homedir(),'AppData','Local','ProtonReader'),
      read:privateInput(),write:line=>{
        if(line==='RUNNING')clearTimeout(guard)
        process.stdout.write(line+'\n')
      }})
    if(!ok)process.exitCode=1
  }finally{clearTimeout(guard);process.stdin.destroy()}
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  main().catch(()=>{process.exitCode=2})
}
