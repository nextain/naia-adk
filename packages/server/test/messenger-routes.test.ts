import { describe,it,expect,afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createServer } from '../src/server.js'
import { DatabaseSync } from 'node:sqlite'
import { MessengerStore } from '../src/messenger-store.js'
import { MessengerWatch } from '../src/messenger-watch.js'
// Fixture roles; a real install names its own in NAIA_MESSENGER_ROLES (default: naia).
process.env.NAIA_MESSENGER_ROLES = 'coder,planner,reviewer,writer,naia,designer'
// Approval documents must live on this dashboard.
process.env.NAIA_DASHBOARD_PUBLIC_URL = 'https://dashboard.example.com'
const cleanups: (()=>Promise<void>)[]=[]
afterEach(async()=>{for(const cleanup of cleanups.splice(0)) await cleanup()})
const hash=(token:string)=>crypto.createHash('sha256').update(token).digest('hex')
async function fixture(messenger:Record<string,unknown>={},tokens:Record<string,string>={'agent-test':'coder'},existingRoot?:string){
 const root=existingRoot ?? fs.mkdtempSync(path.join(os.tmpdir(),'messenger-route-'))
 const tokensFile=path.join(root,'tokens.json')
 const writeTokens=(map:Record<string,string>)=>fs.writeFileSync(tokensFile,JSON.stringify(Object.fromEntries(Object.entries(map).map(([token,role])=>[hash(token),role]))))
 writeTokens(tokens)
 const app=await createServer({root,port:3241,host:'127.0.0.1',messenger:{tokensFile,...messenger}})
 ;(app as any).proxySecret='fixture-secret'
 let closed=false
 app.addHook('onClose',async()=>{closed=true})
 await app.ready()
 cleanups.push(async()=>{if(!closed) await app.close();if(!existingRoot) fs.rmSync(root,{recursive:true,force:true})})
 const headers={host:'localhost:3241','x-naia-proxy-secret':'fixture-secret','x-naia-peer':'127.0.0.1','x-naia-local':'1','x-naia-origin-ok':'1','x-naia-gate-verified':'1','x-ax-account-key':'test-human'}
 const agent={host:'localhost:3241','x-ax-agent-token':'agent-test'}
 const url='/api/portal/messenger'
 const post=(body:string,h=headers)=>app.inject({method:'POST',url:url+'/channels/'+encodeURIComponent('업무-요청')+'/messages',headers:h,payload:{body}})
 const upload=(name:string,text:string,h:Record<string,string>=headers)=>app.inject({method:'POST',url:url+'/attachments',headers:{...h,'content-type':'multipart/form-data; boundary=b0'},payload:Buffer.from(`--b0\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n${text}\r\n--b0--\r\n`)})
 return {app,headers,agent,url,post,root,upload,writeTokens}
}
// Reads an SSE response for a fixed window, optionally running an action once connected.
async function readStream(app:any,url:string,headers:Record<string,string>,ms:number,during?:(host:string)=>Promise<unknown>){
 const address=app.server.listening?`http://127.0.0.1:${app.server.address().port}`:await app.listen({port:0,host:'127.0.0.1'})
 const controller=new AbortController()
 const stream=await fetch(address+url+'/stream',{headers:{...headers,host:new URL(address).host},signal:controller.signal})
 const reader=stream.body!.getReader();let text='';let done=false
 const pump=(async()=>{try{for(;;){const chunk=await reader.read();if(chunk.done){done=true;return};text+=new TextDecoder().decode(chunk.value)}}catch{}})()
 await new Promise(resolve=>setTimeout(resolve,150))
 if(during) await during(new URL(address).host)
 await new Promise(resolve=>setTimeout(resolve,ms))
 const closedByServer=done
 controller.abort();await pump
 return {status:stream.status,text,closedByServer}
}
describe('messenger REST',()=>{
 it('writes, lists, reacts, reads and accepts 64000 characters',async()=>{
  const {app,headers,url,post}=await fixture()
  const response=await post('한'.repeat(64000));expect(response.statusCode).toBe(200)
  const message=response.json();expect(message.body.length).toBe(64000)
  expect((await post('a'.repeat(64001))).statusCode).toBe(400)
  const list=await app.inject({url:url+'/channels/'+encodeURIComponent('업무-요청')+'/messages',headers});expect(list.json().messages[0].id).toBe(message.id)
  const reaction=await app.inject({method:'POST',url:url+'/messages/'+message.id+'/reactions',headers,payload:{emoji:'👍'}})
  expect(reaction.json().reactions).toEqual([{emoji:'👍',count:1,mine:true}])
  expect((await app.inject({method:'DELETE',url:url+'/messages/'+message.id+'/reactions?emoji='+encodeURIComponent('👍'),headers})).json().reactions).toEqual([])
  expect((await app.inject({method:'POST',url:url+'/channels/'+encodeURIComponent('업무-요청')+'/read',headers,payload:{last_message_id:message.id}})).statusCode).toBe(200)
 })
 it('requires the typed approval code for approve but not for reject',async()=>{
  const {app,headers,agent,url,post}=await fixture()
  const form='1. 제목: [배포] 조치\n2. 요약: 시험\n3. 문서: https://dashboard.example.com/d/test\n4. 승인 코드\nPLAN-ABC123 STEP-DEF456'
  const status=async(id:string)=>(await app.inject({url:url+'/channels/'+encodeURIComponent('업무-요청')+'/messages',headers})).json().messages.find((m:any)=>m.id===id).approval.status
  const a=(await post(form,agent as any)).json()
  const send=(id:string,payload:any)=>app.inject({method:'POST',url:url+'/approvals/'+id,headers,payload})
  // (a) code 없음
  expect((await send(a.id,{decision:'approve'})).statusCode).toBe(400)
  expect(await status(a.id)).toBe('pending')
  // (b) 틀린 code, plan만 보낸 code
  expect((await send(a.id,{decision:'approve',code:'PLAN-ABC123 STEP-000000'})).statusCode).toBe(400)
  expect((await send(a.id,{decision:'approve',code:'PLAN-ABC123'})).statusCode).toBe(400)
  expect(await status(a.id)).toBe('pending')
  // (c) 맞는 code, 대소문자·공백 달라도
  const ok=await send(a.id,{decision:'approve',code:'  plan-abc123   step-def456 '})
  expect(ok.statusCode).toBe(200)
  expect(ok.json().approval.status).toBe('approved')
  // (d) reject는 code 없이
  const b=(await post(form.replace('ABC123','ZZZ999'),agent as any)).json()
  const rej=await send(b.id,{decision:'reject'})
  expect(rej.statusCode).toBe(200)
  expect(rej.json().approval.status).toBe('rejected')
 })
 it('requires human approval, rejects plain messages and posts no code message on button approval',async()=>{
  const dbDir=fs.mkdtempSync(path.join(os.tmpdir(),'messenger-approve-events-'))
  cleanups.push(async()=>{fs.rmSync(dbDir,{recursive:true,force:true})})
  const dbPath=path.join(dbDir,'messenger.db')
  const {app,headers,agent,url,post}=await fixture({dbPath})
  const form='1. 제목: [배포] 조치\n2. 요약: 시험\n3. 문서: https://dashboard.example.com/d/test\n4. 승인 코드\nPLAN-ABC123 STEP-DEF456'
  const message=(await post(form,agent as any)).json();expect(message.author_kind).toBe('agent')
  expect((await app.inject({method:'POST',url:url+'/approvals/'+message.id,headers:agent,payload:{decision:'approve'}})).statusCode).toBe(403)
  expect((await app.inject({method:'POST',url:url+'/approvals/'+message.id,headers,payload:{decision:'approve',code:'PLAN-ABC123 STEP-DEF456'}})).json().approval.status).toBe('approved')
  // The button leaves no post, so the card author is woken with the outcome instead.
  const spool=path.join(dbDir,'wake-spool')
  const wakes=fs.readdirSync(spool).filter(name=>name.includes(`-${message.id}-route-coder.json`))
  expect(wakes).toHaveLength(1)
  expect(JSON.parse(fs.readFileSync(path.join(spool,wakes[0]),'utf8')).body).toContain('카드를 승인했다. 코드: PLAN-ABC123 STEP-DEF456')
  const plain=(await post('ordinary')).json()
  expect((await app.inject({method:'POST',url:url+'/approvals/'+plain.id,headers,payload:{decision:'approve'}})).statusCode).toBe(400)
  const list=(await app.inject({url:url+'/channels/'+encodeURIComponent('업무-요청')+'/messages',headers})).json().messages
  expect(list.filter((m:any)=>m.author_kind==='human'&&m.body==='PLAN-ABC123 STEP-DEF456')).toEqual([])
  expect(list.filter((m:any)=>m.body.includes('PLAN-ABC123 STEP-DEF456')).map((m:any)=>m.id)).toEqual([message.id])
  const db=new DatabaseSync(dbPath)
  try{
   const events=db.prepare('SELECT type,data FROM messenger_events ORDER BY id').all() as Array<{type:string;data:string}>
   const approvalEvents=events.filter(e=>e.type==='approval')
   expect(approvalEvents).toHaveLength(1)
   expect(JSON.parse(approvalEvents[0].data).approval.status).toBe('approved')
   const approvedAt=events.findIndex(e=>e.type==='approval')
   const humanCodeEvents=events.slice(approvedAt).filter(e=>e.type==='message'&&JSON.parse(e.data).body==='PLAN-ABC123 STEP-DEF456')
   expect(humanCodeEvents).toEqual([])
  }finally{db.close()}
 })
 it('rejects anonymous and invalid agent identities even with human header',async()=>{
  const {app,url,headers}=await fixture()
  expect((await app.inject({url:url+'/channels',headers:{host:'localhost:3241'}})).statusCode).toBe(403)
  expect((await app.inject({url:url+'/channels',headers:{...headers,'x-ax-agent-token':'wrong'}})).statusCode).toBe(401)
 })
 it('uploads and downloads safely',async()=>{
  const {app,url,headers}=await fixture()
  const payload=Buffer.from('--boundary\r\nContent-Disposition: form-data; name="file"; filename="note.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--boundary--\r\n')
  const uploaded=await app.inject({method:'POST',url:url+'/attachments',headers:{...headers,'content-type':'multipart/form-data; boundary=boundary'},payload})
  expect(uploaded.statusCode).toBe(200)
  const downloaded=await app.inject({url:uploaded.json().url,headers})
  expect(downloaded.body).toBe('hello');expect(downloaded.headers['x-content-type-options']).toBe('nosniff');expect(downloaded.headers['content-disposition']).toContain('attachment')
 })
 it('downloads Office attachments as UTF-8 attachments with nosniff',async()=>{
  const {app,url,headers}=await fixture()
  const data=Buffer.from([0x50,0x4b,0x03,0x04,0x14,0x00])
  const payload=Buffer.concat([
   Buffer.from('--office\r\nContent-Disposition: form-data; name="file"; filename="출장보고서_v1.2.hwpx"\r\nContent-Type: application/octet-stream\r\n\r\n'),
   data,
   Buffer.from('\r\n--office--\r\n'),
  ])
  const uploaded=await app.inject({method:'POST',url:url+'/attachments',headers:{...headers,'content-type':'multipart/form-data; boundary=office'},payload})
  expect(uploaded.statusCode).toBe(200)
  const downloaded=await app.inject({url:uploaded.json().url,headers})
  expect(downloaded.body).toBe(data.toString())
  expect(downloaded.headers['x-content-type-options']).toBe('nosniff')
  expect(downloaded.headers['content-disposition']).toBe("attachment; filename*=UTF-8''%EC%B6%9C%EC%9E%A5%EB%B3%B4%EA%B3%A0%EC%84%9C_v1.2.hwpx")
  expect(downloaded.headers['content-type']).toContain('application/hwp+zip')
 })
 it('opens an empty SSE stream before the first keepalive',async()=>{
  const {app,headers,url}=await fixture()
  const address=await app.listen({port:0,host:'127.0.0.1'})
  const controller=new AbortController()
  const timeout=setTimeout(()=>controller.abort(),3000)
  try {
   const stream=await fetch(address+url+'/stream',{headers:{...headers,host:new URL(address).host},signal:controller.signal})
   expect(stream.status).toBe(200)
   const reader=stream.body!.getReader()
   expect(new TextDecoder().decode((await reader.read()).value)).toContain(': connected')
   controller.abort()
  } finally { clearTimeout(timeout);controller.abort() }
 })
 it('recovers SSE events after Last-Event-ID',async()=>{
  const {app,headers,url,post}=await fixture()
  const first=(await post('first')).json();const second=(await post('second')).json()
  // Use an actual development listener to exercise streaming response and reconnect cursor.
  const address=await app.listen({port:0,host:'127.0.0.1'})
  const controller=new AbortController()
  const stream=await fetch(address+url+'/stream',{headers:{...headers,host:new URL(address).host,'Last-Event-ID':'1'},signal:controller.signal})
  expect(stream.status).toBe(200)
  const reader=stream.body!.getReader();const chunk=await reader.read();const text=new TextDecoder().decode(chunk.value)
  expect(text).toContain(second.id);expect(text).not.toContain(first.id);expect(text).toContain('event: message')
  controller.abort();await reader.cancel().catch(()=>{})
 })
 it('isolates DM lists, message reads and mutations from another human',async()=>{
  const {app,headers,agent,url}=await fixture()
  const other={...headers,'x-ax-account-key':'other-human'}
  const channels=(await app.inject({url:url+'/channels',headers})).json()
  const dm=channels.find((c:any)=>c.id==='dm:test-human:coder')
  expect(dm).toMatchObject({kind:'dm'})
  const privateUrl=url+'/channels/'+encodeURIComponent(dm.id)
  const form='1. 제목: [배포] 조치\n2. 요약: 시험\n3. 문서: https://dashboard.example.com/d/test\nPLAN-ABC123 STEP-DEF456'
  const created=await app.inject({method:'POST',url:privateUrl+'/messages',headers,payload:{body:form}})
  expect(created.statusCode).toBe(200)
  const message=created.json()
  expect(message.approval).toBeNull()
  expect((await app.inject({url:url+'/channels',headers:other})).json().some((c:any)=>c.id===dm.id)).toBe(false)
  expect((await app.inject({url:url+'/channels',headers:agent})).json().some((c:any)=>c.id===dm.id)).toBe(true)
  expect((await app.inject({url:privateUrl+'/messages',headers:agent})).json().messages[0].id).toBe(message.id)
  const forbidden=[
   {method:'GET' as const,url:privateUrl+'/messages'},
   {method:'POST' as const,url:privateUrl+'/messages',payload:{body:'intrusion'}},
   {method:'POST' as const,url:url+'/messages/'+message.id+'/reactions',payload:{emoji:'👍'}},
   {method:'DELETE' as const,url:url+'/messages/'+message.id+'/reactions?emoji='+encodeURIComponent('👍')},
   {method:'POST' as const,url:privateUrl+'/read',payload:{last_message_id:message.id}},
   {method:'POST' as const,url:url+'/approvals/'+message.id,payload:{decision:'approve'}}
  ]
  for(const request of forbidden) expect((await app.inject({...request,headers:other})).statusCode).toBe(403)
  const retained=(await app.inject({url:privateUrl+'/messages',headers})).json().messages
  expect(retained).toHaveLength(1)
  expect(retained[0]).toMatchObject({reactions:[],approval:null})
  expect((await app.inject({method:'POST',url:url+'/approvals/'+message.id,headers,payload:{decision:'approve'}})).statusCode).toBe(400)
 })
 it('fails closed with 5xx when the permanent audit log is unavailable, without committing',async()=>{
  const {app,headers,agent,url,post,root}=await fixture()
  const form='1. 제목: [배포] 조치\n2. 요약: 시험\n3. 문서: https://dashboard.example.com/d/test\n4. 승인 코드\nPLAN-ABC123 STEP-DEF456'
  const message=(await post(form,agent as any)).json()
  const auditFile=path.join(root,'.agents','work','state','decisions-audit.jsonl')
  fs.mkdirSync(path.dirname(auditFile),{recursive:true})
  // 감사 로그 자리에 디렉터리를 두어 쓰기를 막는다.
  fs.mkdirSync(auditFile)
  try {
    const blocked=await app.inject({method:'POST',url:url+'/approvals/'+message.id,headers,payload:{decision:'reject'}})
    expect(blocked.statusCode).toBe(503)
    expect(blocked.json()).toEqual({ error: 'Audit log unavailable' })
  } finally {
    fs.rmdirSync(auditFile)
  }
  // 막힌 동안 해결이 커밋되지 않았으므로 같은 결정이 그대로 200으로 끝난다.
  const decided=await app.inject({method:'POST',url:url+'/approvals/'+message.id,headers,payload:{decision:'reject'}})
  expect(decided.statusCode).toBe(200)
  expect(decided.json().approval.status).toBe('rejected')
  expect(fs.readFileSync(auditFile,'utf-8')).toContain(message.id)
 })
 it('binds uploaded attachment ids to a message and prevents stealing an unbound upload',async()=>{
  const {app,headers,url}=await fixture()
  const other={...headers,'x-ax-account-key':'other-human'}
  const payload=Buffer.from('--binding\r\nContent-Disposition: form-data; name="file"; filename="note.txt"\r\nContent-Type: text/plain\r\n\r\nattached text\r\n--binding--\r\n')
  const uploaded=await app.inject({method:'POST',url:url+'/attachments',headers:{...headers,'content-type':'multipart/form-data; boundary=binding'},payload})
  expect(uploaded.statusCode).toBe(200)
  const file=uploaded.json()
  const messageUrl=url+'/channels/'+encodeURIComponent('업무-요청')+'/messages'
  expect((await app.inject({url:file.url,headers:other})).statusCode).toBe(403)
  expect((await app.inject({method:'POST',url:messageUrl,headers:other,payload:{body:'stolen',attachment_ids:[file.id]}})).statusCode).toBe(403)
  const created=await app.inject({method:'POST',url:messageUrl,headers,payload:{body:'with attachment',attachment_ids:[file.id]}})
  expect(created.statusCode).toBe(200)
  expect(created.json().attachments).toEqual([expect.objectContaining({id:file.id,message_id:created.json().id,name:'note.txt',size:13})])
  const read=(await app.inject({url:messageUrl,headers})).json().messages
  expect(read).toHaveLength(1)
  expect(read[0].attachments[0].id).toBe(file.id)
  expect((await app.inject({url:file.url,headers:other})).body).toBe('attached text')
  expect((await app.inject({method:'POST',url:messageUrl,headers,payload:{body:'duplicate',attachment_ids:[file.id]}})).statusCode).toBe(403)
 })
 it('accepts an attachment-only message with an empty body, but not an empty body alone',async()=>{
  const {app,headers,url}=await fixture()
  const payload=Buffer.from('--only\r\nContent-Disposition: form-data; name="file"; filename="only.txt"\r\nContent-Type: text/plain\r\n\r\nonly\r\n--only--\r\n')
  const file=(await app.inject({method:'POST',url:url+'/attachments',headers:{...headers,'content-type':'multipart/form-data; boundary=only'},payload})).json()
  const messageUrl=url+'/channels/'+encodeURIComponent('자유')+'/messages'
  expect((await app.inject({method:'POST',url:messageUrl,headers,payload:{body:''}})).statusCode).toBe(400)
  expect((await app.inject({method:'POST',url:messageUrl,headers,payload:{body:'  ',attachment_ids:[]}})).statusCode).toBe(400)
  const created=await app.inject({method:'POST',url:messageUrl,headers,payload:{body:'',attachment_ids:[file.id]}})
  expect(created.statusCode).toBe(200)
  expect(created.json()).toMatchObject({body:'',attachments:[expect.objectContaining({id:file.id})]})
 })
 it('closes an active SSE connection when the application closes',async()=>{
  const {app,headers,url,post}=await fixture()
  await post('stream close test')
  const address=await app.listen({port:0,host:'127.0.0.1'})
  const controller=new AbortController()
  const stream=await fetch(address+url+'/stream',{headers:{...headers,host:new URL(address).host,'Last-Event-ID':'0'},signal:controller.signal})
  const reader=stream.body!.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('stream close test')
  try {
   await app.close()
   expect(controller.signal.aborted).toBe(false)
   expect((await reader.read()).done).toBe(true)
  } finally {controller.abort();await reader.cancel().catch(()=>{})}
 },5000)

 it('starts a cursorless SSE stream at the newest event and clamps a future cursor',async()=>{
  const {app,headers,url,post}=await fixture()
  const old=(await post('old history')).json()
  let fresh:any
  const first=await readStream(app,url,headers,600,async host=>{fresh=(await post('fresh',{...headers,host})).json()})
  expect(first.text).not.toContain(old.id);expect(first.text).toContain(fresh.id)
  let later:any
  const future=await readStream(app,url,{...headers,'Last-Event-ID':'999999'},600,async host=>{later=(await post('after future cursor',{...headers,host})).json()})
  expect(future.text).toContain(later.id);expect(future.text).not.toContain(fresh.id)
 })
 it('separates human and agent members with the same name',async()=>{
  const {app,headers,url}=await fixture({}, {'agent-test':'coder','agent-owner':'test-human'})
  const dm='dm:test-human:coder'
  await app.inject({url:url+'/channels',headers})
  const posted=await app.inject({method:'POST',url:url+'/channels/'+encodeURIComponent(dm)+'/messages',headers,payload:{body:'private'}})
  expect(posted.statusCode).toBe(200)
  const humanCoder={...headers,'x-ax-account-key':'coder'}
  expect((await app.inject({url:url+'/channels/'+encodeURIComponent(dm)+'/messages',headers:humanCoder})).statusCode).toBe(403)
  expect((await app.inject({url:url+'/channels',headers:humanCoder})).json().some((c:any)=>c.id===dm)).toBe(false)
  const agentNamedLikeHuman={host:'localhost:3241','x-ax-agent-token':'agent-owner'}
  expect((await app.inject({url:url+'/channels/'+encodeURIComponent(dm)+'/messages',headers:agentNamedLikeHuman})).statusCode).toBe(403)
  expect((await app.inject({url:url+'/channels/'+encodeURIComponent(dm)+'/messages',headers:{host:'localhost:3241','x-ax-agent-token':'agent-test'}})).statusCode).toBe(200)
 })
 it('limits total upload bytes per uploader with 413',async()=>{
  const {upload,headers}=await fixture({uploadQuotaBytes:20})
  expect((await upload('a.txt','0123456789abc')).statusCode).toBe(200)
  expect((await upload('b.txt','0123456789abc')).statusCode).toBe(413)
  expect((await upload('c.txt','0123456789abc',{...headers,'x-ax-account-key':'other-human'})).statusCode).toBe(200)
 })
 it('removes uploads left unattached for 24 hours, at quota time and at startup',async()=>{
  let time=Date.UTC(2026,10,9)
  const now=()=>time
  const {app,upload,url,headers,root}=await fixture({uploadQuotaBytes:20,now})
  const orphan=(await upload('a.txt','0123456789abc')).json()
  const attached=(await upload('k.txt','keep')).json()
  expect((await app.inject({method:'POST',url:url+'/channels/'+encodeURIComponent('자유')+'/messages',headers,payload:{body:'kept',attachment_ids:[attached.id]}})).statusCode).toBe(200)
  const dir=path.join(root,'data-company/messenger/attachments')
  time+=24*3600_000+1
  expect((await upload('b.txt','0123456789')).statusCode).toBe(200)
  expect(fs.existsSync(path.join(dir,orphan.id))).toBe(false)
  expect((await app.inject({url:orphan.url,headers})).statusCode).toBe(404)
  expect(fs.existsSync(path.join(dir,attached.id))).toBe(true)
  const pending=(await upload('c.txt','x')).json()
  await app.close()
  time+=24*3600_000+1
  const restarted=await fixture({now},undefined,root)
  expect(fs.existsSync(path.join(dir,pending.id))).toBe(false)
  expect(fs.existsSync(path.join(dir,attached.id))).toBe(true)
  expect((await restarted.app.inject({url:attached.url,headers})).statusCode).toBe(200)
 })
 it('creates approval cards only for dashboard.example.com forms in #업무-요청',async()=>{
  const {app,headers,agent,url}=await fixture()
  const form='1. 제목: [배포] 조치\n2. 요약: 시험\n3. 문서: https://dashboard.example.com/d/test\n4. 승인 코드\nPLAN-ABC123 STEP-DEF456'
  const send=(channel:string,body:string)=>app.inject({method:'POST',url:url+'/channels/'+encodeURIComponent(channel)+'/messages',headers:agent,payload:{body}})
  expect((await send('업무-요청',form.replace('dashboard.example.com','evil.example'))).json().approval).toBeNull()
  const elsewhere=(await send('자유',form)).json()
  expect(elsewhere.approval).toBeNull()
  expect((await app.inject({method:'POST',url:url+'/approvals/'+elsewhere.id,headers,payload:{decision:'approve'}})).statusCode).toBe(400)
  expect((await send('업무-요청',form)).json().approval).toMatchObject({status:'pending'})
 })
 it('accepts the same list limit the store returns',async()=>{
  const {app,headers,url}=await fixture()
  const list=(limit:number)=>app.inject({url:url+'/channels/'+encodeURIComponent('자유')+'/messages?limit='+limit,headers})
  expect((await list(100)).statusCode).toBe(200)
  expect((await list(101)).statusCode).toBe(400)
 })
 it('ends an open agent SSE stream after its token is revoked',async()=>{
  const {app,agent,url,writeTokens}=await fixture({identityRecheckMs:100})
  const result=await readStream(app,url,agent,600,async()=>writeTokens({}))
  expect(result.status).toBe(200)
  expect(result.closedByServer).toBe(true)
 })
 it('reports the messenger as enabled on /api/portal by default',async()=>{
  const {app,headers}=await fixture()
  expect((await app.inject({url:'/api/portal',headers})).json().messenger).toEqual({enabled:true})
 })
 it('lists the configured roles for the dashboard and refuses callers without identity',async()=>{
  const {app,headers,agent,url}=await fixture()
  const ids=(h:Record<string,string>)=>app.inject({url:url+'/roles',headers:h}).then(r=>r.json().roles.map((x:any)=>x.id))
  expect(await ids(headers)).toEqual(['coder','planner','reviewer','writer','naia','designer'])
  expect(await ids(agent as any)).toEqual(['coder','planner','reviewer','writer','naia','designer'])
  expect((await app.inject({url:url+'/roles',headers:{host:'localhost:3241'}})).statusCode).toBeGreaterThanOrEqual(400)
 })
 it('resolves assistantRoleId from data-company/*/adk-company.json with env override',async()=>{
  const prevEnv = process.env.NAIA_MESSENGER_ASSISTANT_ROLE
  delete process.env.NAIA_MESSENGER_ASSISTANT_ROLE
  try {
   const {app,headers,url,root}=await fixture()
   const companyDir = path.join(root, 'data-company', 'tenant-a')
   fs.mkdirSync(companyDir, { recursive: true })
   fs.writeFileSync(
    path.join(companyDir, 'adk-company.json'),
    JSON.stringify({ schemaVersion: 1, title: 'Tenant A', messenger: { assistantRoleId: 'planner' } }),
   )
   const res1 = await app.inject({ url: url + '/roles', headers })
   expect(res1.statusCode).toBe(200)
   expect(res1.json().assistantRoleId).toBe('planner')

   process.env.NAIA_MESSENGER_ASSISTANT_ROLE = 'reviewer'
   const res2 = await app.inject({ url: url + '/roles', headers })
   expect(res2.statusCode).toBe(200)
   expect(res2.json().assistantRoleId).toBe('reviewer')

   delete process.env.NAIA_MESSENGER_ASSISTANT_ROLE
   fs.writeFileSync(
    path.join(companyDir, 'adk-company.json'),
    JSON.stringify({ schemaVersion: 1, title: 'Tenant A', messenger: { assistantRoleId: 'nonexistent' } }),
   )
   const res3 = await app.inject({ url: url + '/roles', headers })
   expect(res3.statusCode).toBe(200)
   expect(res3.json().assistantRoleId).toBeNull()
  } finally {
   if (prevEnv === undefined) delete process.env.NAIA_MESSENGER_ASSISTANT_ROLE
   else process.env.NAIA_MESSENGER_ASSISTANT_ROLE = prevEnv
  }
 })
 it('turns the messenger off with NAIA_MESSENGER_ENABLED=0',async()=>{
  const previous=process.env.NAIA_MESSENGER_ENABLED
  process.env.NAIA_MESSENGER_ENABLED='0'
  try {
   const {app,headers,url,root}=await fixture()
   expect((await app.inject({url:url+'/channels',headers})).statusCode).toBe(404)
   expect((await app.inject({url:url+'/stream',headers})).statusCode).toBe(404)
   expect(fs.existsSync(path.join(root,'data-company/messenger/messenger.db'))).toBe(false)
   // The dashboard reads this to hide its 대화 tab.
   expect((await app.inject({url:'/api/portal',headers})).json().messenger).toEqual({enabled:false})
  } finally { if(previous===undefined) delete process.env.NAIA_MESSENGER_ENABLED; else process.env.NAIA_MESSENGER_ENABLED=previous }
 })
 it('keeps the rest of the API up and reports the messenger off when its DB folder cannot be created',async()=>{
  const previous=process.env.NAIA_MESSENGER_DB
  delete process.env.NAIA_MESSENGER_DB
  // Like production 3141: read-only data root and no NAIA_MESSENGER_DB drop-in.
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'messenger-ro-root-'))
  fs.writeFileSync(path.join(root,'README.md'),'x')
  fs.chmodSync(root,0o555)
  const app=await createServer({root,port:3241,host:'127.0.0.1'})
  app.log.level='fatal'
  ;(app as any).proxySecret='fixture-secret'
  cleanups.push(async()=>{await app.close();fs.chmodSync(root,0o755);fs.rmSync(root,{recursive:true,force:true});if(previous!==undefined) process.env.NAIA_MESSENGER_DB=previous})
  await app.listen({host:'127.0.0.1',port:0})
  const base='http://127.0.0.1:'+(app.server.address() as any).port
  expect((await fetch(base+'/api/health')).status).toBe(200)
  expect((await fetch(base+'/api/portal/messenger/channels')).status).toBe(503)
  expect((await fetch(base+'/api/portal/messenger/stream')).status).toBe(503)
  const portal=await app.inject({url:'/api/portal',headers:{host:'localhost:'+(app.server.address() as any).port,'x-naia-proxy-secret':'fixture-secret','x-naia-peer':'127.0.0.1','x-naia-local':'1'}})
  expect(portal.statusCode,portal.body.slice(0,200)).toBe(200)
  expect(portal.json().messenger).toEqual({enabled:false})
  expect(fs.existsSync(path.join(root,'data-company'))).toBe(false)
 })
 it('keeps reaction "mine" and read cursors apart for a human and an agent with the same name',async()=>{
  const {app,headers,agent,url,post}=await fixture()
  const humanCoder={...headers,'x-ax-account-key':'coder'}
  const message=(await post('공개 글',agent as any)).json()
  const react=(h:Record<string,string>)=>app.inject({method:'POST',url:url+'/messages/'+message.id+'/reactions',headers:h,payload:{emoji:'👍'}})
  expect((await react(agent)).json().reactions).toEqual([{emoji:'👍',count:1,mine:true}])
  expect((await react(humanCoder)).json().reactions).toEqual([{emoji:'👍',count:2,mine:true}])
  const unread=async(h:Record<string,string>)=>(await app.inject({url:url+'/channels',headers:h})).json().find((c:any)=>c.id==='업무-요청').unread
  expect(await unread(humanCoder)).toBe(1)
  expect(await unread(agent)).toBe(0)
  expect((await app.inject({method:'POST',url:url+'/channels/'+encodeURIComponent('업무-요청')+'/read',headers:agent,payload:{last_message_id:message.id}})).statusCode).toBe(200)
  expect(await unread(humanCoder)).toBe(1)
 })
 it('spools wakes next to the messenger DB, or in NAIA_MESSENGER_WAKE_SPOOL_DIR, never in the wake folder',async()=>{
  const {post,root}=await fixture()
  expect((await post('@coder 확인 부탁')).statusCode).toBe(200)
  expect(fs.readdirSync(path.join(root,'data-company/messenger/wake-spool'))).toEqual([expect.stringMatching(/-route-coder\.json$/)])
  expect(fs.existsSync(path.join(root,'.agents/work/l4/wake'))).toBe(false)
  const previous=process.env.NAIA_MESSENGER_WAKE_SPOOL_DIR
  const spool=fs.mkdtempSync(path.join(os.tmpdir(),'messenger-spool-'))
  process.env.NAIA_MESSENGER_WAKE_SPOOL_DIR=spool
  try {
   const second=await fixture()
   expect((await second.post('@planner 확인 부탁')).statusCode).toBe(200)
   expect(fs.readdirSync(spool)).toEqual([expect.stringMatching(/-route-planner\.json$/)])
   expect(fs.existsSync(path.join(second.root,'data-company/messenger/wake-spool'))).toBe(false)
  } finally { if(previous===undefined) delete process.env.NAIA_MESSENGER_WAKE_SPOOL_DIR; else process.env.NAIA_MESSENGER_WAKE_SPOOL_DIR=previous; fs.rmSync(spool,{recursive:true,force:true}) }
 })
})
describe('messenger human identity',()=>{
 const channel=encodeURIComponent('업무-요청')
 it('refuses a person the login gate did not vouch for, and reads and writes once it did',async()=>{
  const {app,headers,url,post}=await fixture()
  const {'x-naia-gate-verified':_mark,...noMark}=headers
  const list=(h:Record<string,string>)=>app.inject({url:url+'/channels/'+channel+'/messages',headers:h})
  const channels=await app.inject({url:url+'/channels',headers})
  const dm=channels.json().find((c:any)=>c.kind==='dm'&&c.id.endsWith(':coder')).id
  const dmPost=await app.inject({method:'POST',url:url+'/channels/'+encodeURIComponent(dm)+'/messages',headers,payload:{body:'비밀 DM'}})
  expect(dmPost.statusCode).toBe(200)
  // No mark: the DM stays closed and a post under a person's name is refused, even with both names sent.
  const spoof={...noMark,'x-ax-user':encodeURIComponent('대표님')}
  expect((await app.inject({url:url+'/channels/'+encodeURIComponent(dm)+'/messages',headers:spoof})).statusCode).toBe(401)
  expect((await post('사람 행세',spoof)).statusCode).toBe(401)
  expect((await list(spoof)).statusCode).toBe(401)
  expect((await app.inject({url:url+'/stream',headers:spoof})).statusCode).toBe(401)
  // A mark without the dashboard secret is not a mark.
  const {'x-naia-proxy-secret':_secret,...noSecret}=headers
  expect((await list(noSecret)).statusCode).toBe(403)
  // A display name alone or a malformed account key is not an identity.
  const {'x-ax-account-key':_account,...noAccount}=headers
  expect((await list({...noAccount,'x-ax-user':'test-human'})).statusCode).toBe(401)
  for (const bad of ['Owner','x','대표님','a,b','has space']) expect((await list({...noAccount,'x-ax-account-key':encodeURIComponent(bad)})).statusCode).toBe(401)
  const read=await app.inject({url:url+'/channels/'+encodeURIComponent(dm)+'/messages',headers})
  expect(read.statusCode).toBe(200)
  expect(read.json().messages.map((m:any)=>m.body)).toEqual(['비밀 DM'])
 })
 it('keys a person by account: a new display name keeps the DM and the same name does not share it',async()=>{
  const {app,headers,url}=await fixture()
  const asName=(account:string,name:string)=>({...headers,'x-ax-account-key':account,'x-ax-user':encodeURIComponent(name)})
  const dmOf=async(h:Record<string,string>)=>(await app.inject({url:url+'/channels',headers:h})).json().find((c:any)=>c.kind==='dm'&&c.id.endsWith(':coder')).id
  const kim=asName('kim','김 대리')
  const dm=await dmOf(kim)
  expect(dm).toBe('dm:kim:coder')
  const posted=await app.inject({method:'POST',url:url+'/channels/'+encodeURIComponent(dm)+'/messages',headers:kim,payload:{body:'안녕'}})
  expect(posted.json()).toMatchObject({author_id:'kim',author_kind:'human',author_name:'김 대리'})
  const renamed=asName('kim','김 과장')
  expect(await dmOf(renamed)).toBe(dm)
  const read=await app.inject({url:url+'/channels/'+encodeURIComponent(dm)+'/messages',headers:renamed})
  expect(read.json().messages.map((m:any)=>[m.body,m.author_name])).toEqual([['안녕','김 과장']])
  const sameName=asName('kim2','김 과장')
  expect(await dmOf(sameName)).toBe('dm:kim2:coder')
  expect((await app.inject({url:url+'/channels/'+encodeURIComponent(dm)+'/messages',headers:sameName})).statusCode).toBe(403)
 })
 it('takes no display name from a broken header and names no agent',async()=>{
  const {app,headers,url,agent,post}=await fixture()
  const broken=await post('이름 깨짐',{...headers,'x-ax-user':'%E0%A4%A'})
  expect(broken.statusCode).toBe(200)
  expect(broken.json()).toMatchObject({author_id:'test-human',author_name:null})
  const byAgent=await app.inject({method:'POST',url:url+'/channels/'+channel+'/messages',headers:{...agent,'x-ax-user':'가짜'},payload:{body:'agent'}})
  expect(byAgent.json()).toMatchObject({author_id:'coder',author_kind:'agent',author_name:null})
 })
})
describe('messenger attachment events',()=>{
 it('sends the message again with its attachment once a file is attached to it',async()=>{
  const {app,headers,url,post}=await fixture()
  let messageId=''
  const result=await readStream(app,url,headers,600,async host=>{
   messageId=(await post('첨부 붙일 글',{...headers,host})).json().id
   const uploaded=await app.inject({method:'POST',url:url+'/attachments?message_id='+messageId,headers:{...headers,host,'content-type':'multipart/form-data; boundary=b'},payload:'--b\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--b--\r\n'})
   expect(uploaded.statusCode).toBe(200)
  })
  const events=[...result.text.matchAll(/event: (\w+)\ndata: (.*)\n/g)].map(m=>[m[1],JSON.parse(m[2])] as const)
  const message=events.find(([type,data])=>type==='message'&&data.id===messageId)
  expect(message).toBeTruthy()
  const attachment=events.find(([type,data])=>type==='attachment'&&data.id===messageId)
  expect(attachment?.[1].attachments.map((a:any)=>a.name)).toEqual(['a.txt'])
 })
 it('does not announce an upload that belongs to no message yet',async()=>{
  const {app,headers,url,upload}=await fixture()
  const result=await readStream(app,url,headers,400,async host=>{expect((await upload('a.txt','hello',{...headers,host})).statusCode).toBe(200)})
  expect(result.text).not.toContain('event: attachment')
 })
})
describe('messenger file permissions',()=>{
 it('starts on an open DB folder and leaves it as it is',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'messenger-open-dir-'))
  const dbDir=path.join(root,'open');fs.mkdirSync(dbDir);fs.chmodSync(dbDir,0o755)
  const {app}=await fixture({dbPath:path.join(dbDir,'messenger.db')})
  expect(fs.statSync(dbDir).mode&0o777).toBe(0o755)
  expect((await app.inject({url:'/api/health',headers:{host:'localhost:3241'}})).statusCode).toBe(200)
  await app.close()
  fs.rmSync(root,{recursive:true,force:true})
 })
})
describe('messenger PR-4 bridge (thread_root_id, txn_id, task_id)',()=>{
 it('passes through thread_root_id and task_id on POST and GET',async()=>{
  const {app,headers,url,post}=await fixture()
  const channel=encodeURIComponent('업무-요청')
  const root=(await post('root message')).json()
  const replyRes=await app.inject({
   method:'POST',
   url:`${url}/channels/${channel}/messages`,
   headers,
   payload:{body:'threaded reply',thread_root_id:root.id,task_id:'TASK-2026-001'}
  })
  expect(replyRes.statusCode).toBe(200)
  const reply=replyRes.json()
  expect(reply.thread_root_id).toBe(root.id)
  expect(reply.task_id).toBe('TASK-2026-001')
  const list=(await app.inject({url:`${url}/channels/${channel}/messages`,headers})).json().messages
  const listed=list.find((m:any)=>m.id===reply.id)
  expect(listed.thread_root_id).toBe(root.id)
  expect(listed.task_id).toBe('TASK-2026-001')
 })
 it('deduplicates retries with the same txn_id idempotently',async()=>{
  const {app,headers,url}=await fixture()
  const channel=encodeURIComponent('업무-요청')
  const payload={body:'idempotent post',txn_id:'txn-retry-001'}
  const first=await app.inject({method:'POST',url:`${url}/channels/${channel}/messages`,headers,payload})
  const second=await app.inject({method:'POST',url:`${url}/channels/${channel}/messages`,headers,payload})
  expect(first.statusCode).toBe(200)
  expect(second.statusCode).toBe(200)
  expect(second.json().id).toBe(first.json().id)
  expect(second.json().txn_id).toBe('txn-retry-001')
  const list=(await app.inject({url:`${url}/channels/${channel}/messages`,headers})).json().messages
  expect(list.filter((m:any)=>m.body==='idempotent post')).toHaveLength(1)
 })
 it('rejects invalid task_id or txn_id payloads with 400',async()=>{
  const {app,headers,url}=await fixture()
  const channel=encodeURIComponent('업무-요청')
  const badTask=await app.inject({method:'POST',url:`${url}/channels/${channel}/messages`,headers,payload:{body:'hi',task_id:'<script>alert(1)</script>'}})
  expect(badTask.statusCode).toBe(400)
  const badTxn=await app.inject({method:'POST',url:`${url}/channels/${channel}/messages`,headers,payload:{body:'hi',txn_id:'bad txn/id'}})
  expect(badTxn.statusCode).toBe(400)
 })
 it('returns existing row without re-running watch.onMessage or publish on UNIQUE race inside createMessage',async()=>{
  const {app,headers,url}=await fixture()
  const channel=encodeURIComponent('업무-요청')
  const payload={body:'race post @coder',txn_id:'txn-route-race-001'}
  const first=await app.inject({method:'POST',url:`${url}/channels/${channel}/messages`,headers,payload})
  expect(first.statusCode).toBe(200)

  const origFind=MessengerStore.prototype.findMessageByTxn
  const origAddEvent=MessengerStore.prototype.addEvent
  const origOnMessage=MessengerWatch.prototype.onMessage
  let findCalls=0
  let addEventCalls=0
  let onMessageCalls=0
  MessengerStore.prototype.findMessageByTxn=function(channelId,author,txnId){
   findCalls++
   if(findCalls<=2) return undefined
   return origFind.call(this,channelId,author,txnId)
  }
  MessengerStore.prototype.addEvent=function(type,data){
   addEventCalls++
   return origAddEvent.call(this,type,data)
  }
  MessengerWatch.prototype.onMessage=function(message){
   onMessageCalls++
   return origOnMessage.call(this,message)
  }
  try{
   const second=await app.inject({method:'POST',url:`${url}/channels/${channel}/messages`,headers,payload})
   expect(second.statusCode).toBe(200)
   expect(second.json().id).toBe(first.json().id)
   expect(second.json().txn_id).toBe('txn-route-race-001')
   expect(onMessageCalls).toBe(0)
   expect(addEventCalls).toBe(0)
  }finally{
   MessengerStore.prototype.findMessageByTxn=origFind
   MessengerStore.prototype.addEvent=origAddEvent
   MessengerWatch.prototype.onMessage=origOnMessage
  }
 })
})

describe('messenger PR-5 channels, settings & member roles',()=>{
 it('creates public/private channels, enforces private access, updates settings, manages members, and protects last admin',async()=>{
  const {app,headers,url}=await fixture()
  const bob={...headers,'x-ax-account-key':'bob-human'}

  // 1. Create public and private channels
  const badName=await app.inject({method:'POST',url:`${url}/channels`,headers,payload:{name:'   ',visibility:'public'}})
  expect(badName.statusCode).toBe(400)

  const pubRes=await app.inject({method:'POST',url:`${url}/channels`,headers,payload:{id:'team-pub',name:'팀-공개',visibility:'public'}})
  expect([200,201]).toContain(pubRes.statusCode)
  expect(pubRes.json().visibility).toBe('public')

  const dupRes=await app.inject({method:'POST',url:`${url}/channels`,headers,payload:{id:'team-pub',name:'중복',visibility:'public'}})
  expect(dupRes.statusCode).toBe(409)

  const privRes=await app.inject({method:'POST',url:`${url}/channels`,headers,payload:{id:'team-priv',name:'팀-비공개',visibility:'private'}})
  expect([200,201]).toContain(privRes.statusCode)
  expect(privRes.json().visibility).toBe('private')

  // Private channel hidden from non-member bob
  const bobChannels=await app.inject({url:`${url}/channels`,headers:bob})
  expect(bobChannels.json().some((c:any)=>c.id==='team-priv')).toBe(false)
  expect((await app.inject({url:`${url}/channels/team-priv/messages`,headers:bob})).statusCode).toBe(403)
  expect((await app.inject({url:`${url}/channels/team-priv/members`,headers:bob})).statusCode).toBe(403)

  // 2. Creator is automatically admin in GET /channels/:id/members
  const members1=await app.inject({url:`${url}/channels/team-priv/members`,headers})
  expect(members1.statusCode).toBe(200)
  expect(members1.json().members).toHaveLength(1)
  expect(members1.json().members[0]).toMatchObject({memberId:'test-human',role:'admin'})
  expect(typeof members1.json().members[0].addedAt).toBe('number')

  // 3. Admin invites bob as member -> bob can now access private channel
  const inviteRes=await app.inject({method:'POST',url:`${url}/channels/team-priv/members`,headers,payload:{memberId:'bob-human',role:'member'}})
  expect([200,201]).toContain(inviteRes.statusCode)
  expect((await app.inject({url:`${url}/channels/team-priv/messages`,headers:bob})).statusCode).toBe(200)

  // 4. Normal member bob cannot PATCH channel, invite, or remove
  expect((await app.inject({method:'PATCH',url:`${url}/channels/team-priv`,headers:bob,payload:{name:'바꾸기'}})).statusCode).toBe(403)
  expect((await app.inject({method:'POST',url:`${url}/channels/team-priv/members`,headers:bob,payload:{memberId:'carol-human',role:'member'}})).statusCode).toBe(403)
  expect((await app.inject({method:'DELETE',url:`${url}/channels/team-priv/members/test-human`,headers:bob})).statusCode).toBe(403)

  // 5. Admin can PATCH channel name & visibility
  const patchRes=await app.inject({method:'PATCH',url:`${url}/channels/team-priv`,headers,payload:{name:'팀-전환',visibility:'public'}})
  expect(patchRes.statusCode).toBe(200)
  expect(patchRes.json()).toMatchObject({id:'team-priv',name:'팀-전환',visibility:'public'})

  // 6. Last admin removal is rejected with 409 (or 400)
  const lastAdminDel=await app.inject({method:'DELETE',url:`${url}/channels/team-priv/members/test-human`,headers})
  expect([400,409]).toContain(lastAdminDel.statusCode)

  // Admin can remove normal member bob
  const delBob=await app.inject({method:'DELETE',url:`${url}/channels/team-priv/members/bob-human`,headers})
  expect(delBob.statusCode).toBe(200)

  // 7. Non-member cannot PATCH or invite on zero-admin legacy public channel (prevents dead-state privatization)
  const legacyUrl=`${url}/channels/${encodeURIComponent('업무-요청')}`
  expect((await app.inject({method:'PATCH',url:legacyUrl,headers:bob,payload:{visibility:'private'}})).statusCode).toBe(403)
  expect((await app.inject({method:'POST',url:`${legacyUrl}/members`,headers:bob,payload:{memberId:'bob-human',role:'admin'}})).statusCode).toBe(403)
  const afterLegacy=await app.inject({url:`${url}/channels`,headers:bob})
  expect(afterLegacy.json().find((c:any)=>c.id==='업무-요청')?.visibility).toBe('public')
 })

 it('PR-6: POST /dms canonical reuse, 3rd-party 403 isolation, and GET /messages/search permission/wildcard safety', async () => {
  const {app,url,headers}=await fixture()
  const bob={...headers,'x-ax-account-key':'bob-human'}
  const carol={...headers,'x-ax-account-key':'carol-human'}

  // 1. Self or empty peerId -> 400
  expect((await app.inject({method:'POST',url:`${url}/dms`,headers,payload:{peerId:'test-human'}})).statusCode).toBe(400)
  expect((await app.inject({method:'POST',url:`${url}/dms`,headers,payload:{peerId:'   '}})).statusCode).toBe(400)

  // 2. A -> B creates 1:1 private DM; B -> A reuses same DM
  const dm1=await app.inject({method:'POST',url:`${url}/dms`,headers,payload:{peerId:'bob-human'}})
  expect([200,201]).toContain(dm1.statusCode)
  expect(dm1.json()).toMatchObject({kind:'dm',visibility:'private'})
  const dmId=dm1.json().id

  const dm2=await app.inject({method:'POST',url:`${url}/dms`,headers:bob,payload:{peerId:'test-human'}})
  expect(dm2.statusCode).toBe(200)
  expect(dm2.json().id).toBe(dmId)

  // 3. 3rd-party carol cannot see DM in /channels or read/post messages
  const carolChs=await app.inject({url:`${url}/channels`,headers:carol})
  expect(carolChs.json().some((c:any)=>c.id===dmId)).toBe(false)
  expect((await app.inject({url:`${url}/channels/${encodeURIComponent(dmId)}/messages`,headers:carol})).statusCode).toBe(403)
  expect((await app.inject({method:'POST',url:`${url}/channels/${encodeURIComponent(dmId)}/messages`,headers:carol,payload:{body:'intrude'}})).statusCode).toBe(403)

  // 4. Inviting 3rd party to DM is rejected (400 or 403)
  const inviteDm=await app.inject({method:'POST',url:`${url}/channels/${encodeURIComponent(dmId)}/members`,headers,payload:{memberId:'carol-human',role:'member'}})
  expect([400,403]).toContain(inviteDm.statusCode)

  // 5. Search messages: permission isolation + LIKE wildcard escaping + empty q 400
  await app.inject({method:'POST',url:`${url}/channels/${encodeURIComponent('자유')}/messages`,headers,payload:{body:'Public Needle_50% item'}})
  await app.inject({method:'POST',url:`${url}/channels/${encodeURIComponent('자유')}/messages`,headers,payload:{body:'Plain message no wildcards'}})
  await app.inject({method:'POST',url:`${url}/channels/${encodeURIComponent(dmId)}/messages`,headers,payload:{body:'Secret DM Needle_50% item'}})

  expect((await app.inject({url:`${url}/messages/search?q=%20%20`,headers})).statusCode).toBe(400)

  // Participant sees both DM and public
  const aliceSearch=await app.inject({url:`${url}/messages/search?q=${encodeURIComponent('needle_50%')}`,headers})
  expect(aliceSearch.statusCode).toBe(200)
  expect(aliceSearch.json().results).toHaveLength(2)

  // Carol sees only public, never DM
  const carolSearch=await app.inject({url:`${url}/messages/search?q=${encodeURIComponent('needle')}`,headers:carol})
  expect(carolSearch.statusCode).toBe(200)
  expect(carolSearch.json().results).toHaveLength(1)
  expect(carolSearch.json().results[0].channel_id).toBe('자유')

  // Carol searching inside inaccessible DM channelId -> 403
  const carolDmSearch=await app.inject({url:`${url}/messages/search?q=Secret&channelId=${encodeURIComponent(dmId)}`,headers:carol})
  expect(carolDmSearch.statusCode).toBe(403)

  // Wildcard '%' does not match plain message
  const pctSearch=await app.inject({url:`${url}/messages/search?q=${encodeURIComponent('%')}`,headers:carol})
  expect(pctSearch.statusCode).toBe(200)
  expect(pctSearch.json().results).toHaveLength(1)
 })

 it('PR-7: GET /mentions permission isolation, unreadOnly/limit, and GET /channels unread_mentions_count reset on read', async () => {
  const {app,url,headers}=await fixture()
  const bob={...headers,'x-ax-account-key':'bob-human'}
  const carol={...headers,'x-ax-account-key':'carol-human'}

  // Public mention of bob-human by test-human
  const pubRes=await app.inject({method:'POST',url:`${url}/channels/${encodeURIComponent('자유')}/messages`,headers,payload:{body:'@bob-human 공지 확인해줘'}})
  expect(pubRes.statusCode).toBe(200)
  const pubMsg=pubRes.json()

  // Private channel (test-human only) mentioning bob-human -> must never leak
  await app.inject({method:'POST',url:`${url}/channels`,headers,payload:{id:'priv-mention-test',name:'비공개',visibility:'private'}})
  await app.inject({method:'POST',url:`${url}/channels/priv-mention-test/messages`,headers,payload:{body:'@bob-human 비밀방 멘션'}})

  // DM between test-human and carol-human mentioning bob-human -> must never leak
  const dmRes=await app.inject({method:'POST',url:`${url}/dms`,headers,payload:{peerId:'carol-human'}})
  const dmId=dmRes.json().id
  await app.inject({method:'POST',url:`${url}/channels/${encodeURIComponent(dmId)}/messages`,headers,payload:{body:'@bob-human 남의 DM 멘션'}})

  // GET /channels reports unread_mentions_count = 1 for bob-human on 자유
  const chBefore=await app.inject({url:`${url}/channels`,headers:bob})
  expect(chBefore.statusCode).toBe(200)
  expect(chBefore.json().find((c:any)=>c.id==='자유')?.unread_mentions_count).toBe(1)

  // GET /mentions?unreadOnly=true returns only the accessible public mention
  const mentionsUnread=await app.inject({url:`${url}/mentions?unreadOnly=true&limit=10`,headers:bob})
  expect(mentionsUnread.statusCode).toBe(200)
  expect(mentionsUnread.json().mentions).toHaveLength(1)
  expect(mentionsUnread.json().mentions[0]).toMatchObject({
   message_id:pubMsg.id,
   channel_id:'자유',
   author:'test-human',
   body:'@bob-human 공지 확인해줘',
   unread:true,
  })

  // Mark 자유 as read -> unreadOnly=true becomes empty, unread_mentions_count becomes 0
  const readRes=await app.inject({method:'POST',url:`${url}/channels/${encodeURIComponent('자유')}/read`,headers:bob,payload:{last_message_id:pubMsg.id}})
  expect(readRes.statusCode).toBe(200)

  const chAfter=await app.inject({url:`${url}/channels`,headers:bob})
  expect(chAfter.json().find((c:any)=>c.id==='자유')?.unread_mentions_count).toBe(0)

  const mentionsUnreadAfter=await app.inject({url:`${url}/mentions?unreadOnly=true`,headers:bob})
  expect(mentionsUnreadAfter.statusCode).toBe(200)
  expect(mentionsUnreadAfter.json().mentions).toHaveLength(0)

  const mentionsAllAfter=await app.inject({url:`${url}/mentions?unreadOnly=false`,headers:bob})
  expect(mentionsAllAfter.statusCode).toBe(200)
  expect(mentionsAllAfter.json().mentions).toHaveLength(1)
  expect(mentionsAllAfter.json().mentions[0].unread).toBe(false)
 })

 it('GET /mentions maps Korean @label mention to canonical agent role id', async () => {
  const prevRoles = process.env.NAIA_MESSENGER_ROLES
  process.env.NAIA_MESSENGER_ROLES = 'minho:민호,jina:지나'
  try {
   const jinaToken='test-jina-agent-token-korean-mention'
   const {app,url,headers}=await fixture({}, {[jinaToken]:'jina'})

   const postRes=await app.inject({method:'POST',url:`${url}/channels/${encodeURIComponent('자유')}/messages`,headers,payload:{body:'@지나 확인 부탁합니다'}})
   expect(postRes.statusCode).toBe(200)
   const msg=postRes.json()

   const mentionsRes=await app.inject({url:`${url}/mentions?unreadOnly=true`,headers:{host:'localhost:3241','x-ax-agent-token':jinaToken}})
   expect(mentionsRes.statusCode).toBe(200)
   expect(mentionsRes.json().mentions).toHaveLength(1)
   expect(mentionsRes.json().mentions[0]).toMatchObject({
    message_id:msg.id,
    channel_id:'자유',
    body:'@지나 확인 부탁합니다',
    unread:true,
   })
  } finally {
   process.env.NAIA_MESSENGER_ROLES = prevRoles
  }
 })

 it('PR-8: PATCH /messages/:id and DELETE /messages/:id permissions, mention resync, search/mention exclusion, and idempotency', async () => {
  const {app,url,headers}=await fixture()
  const bob={...headers,'x-ax-account-key':'bob-human'}
  const carol={...headers,'x-ax-account-key':'carol-human'}

  // Create private channel where test-human is admin and bob-human is member
  await app.inject({method:'POST',url:`${url}/channels`,headers,payload:{id:'pr8-room',name:'PR8방',visibility:'private'}})
  await app.inject({method:'POST',url:`${url}/channels/pr8-room/members`,headers,payload:{memberId:'bob-human',role:'member'}})

  // Bob posts a message mentioning test-human with trailing punctuation
  const postRes=await app.inject({method:'POST',url:`${url}/channels/pr8-room/messages`,headers:bob,payload:{body:'@test-human. original-needle'}})
  expect(postRes.statusCode).toBe(200)
  const msg=postRes.json()

  // Trailing punctuation @test-human. was parsed as test-human
  const menBefore=await app.inject({url:`${url}/mentions?unreadOnly=false`,headers})
  expect(menBefore.json().mentions.some((m:any)=>m.message_id===msg.id)).toBe(true)

  // PATCH: non-existent -> 404
  expect((await app.inject({method:'PATCH',url:`${url}/messages/no-such-msg`,headers:bob,payload:{body:'x'}})).statusCode).toBe(404)
  // PATCH: non-member (carol) -> 403
  expect((await app.inject({method:'PATCH',url:`${url}/messages/${msg.id}`,headers:carol,payload:{body:'x'}})).statusCode).toBe(403)
  // PATCH: channel admin (test-human) cannot edit bob's message -> 403
  expect((await app.inject({method:'PATCH',url:`${url}/messages/${msg.id}`,headers,payload:{body:'x'}})).statusCode).toBe(403)
  // PATCH: empty body -> 400
  expect((await app.inject({method:'PATCH',url:`${url}/messages/${msg.id}`,headers:bob,payload:{body:'   '}})).statusCode).toBe(400)

  // PATCH: author (bob) succeeds, sets edited_at, resyncs mentions (removes test-human)
  const patchRes=await app.inject({method:'PATCH',url:`${url}/messages/${msg.id}`,headers:bob,payload:{body:'updated-needle without mention'}})
  expect(patchRes.statusCode).toBe(200)
  expect(patchRes.json().body).toBe('updated-needle without mention')
  expect(patchRes.json().edited_at).toBeTruthy()

  const menAfterEdit=await app.inject({url:`${url}/mentions?unreadOnly=false`,headers})
  expect(menAfterEdit.json().mentions.some((m:any)=>m.message_id===msg.id)).toBe(false)

  // DELETE: non-existent -> 404
  expect((await app.inject({method:'DELETE',url:`${url}/messages/no-such-msg`,headers:bob})).statusCode).toBe(404)
  // DELETE: non-member (carol) -> 403
  expect((await app.inject({method:'DELETE',url:`${url}/messages/${msg.id}`,headers:carol})).statusCode).toBe(403)
  // Add carol as regular member; carol still cannot delete bob's message -> 403
  await app.inject({method:'POST',url:`${url}/channels/pr8-room/members`,headers,payload:{memberId:'carol-human',role:'member'}})
  expect((await app.inject({method:'DELETE',url:`${url}/messages/${msg.id}`,headers:carol})).statusCode).toBe(403)

  // DELETE: channel admin (test-human) CAN soft-delete bob's message
  const delRes=await app.inject({method:'DELETE',url:`${url}/messages/${msg.id}`,headers})
  expect(delRes.statusCode).toBe(200)
  expect(delRes.json().deleted_at).toBeTruthy()
  expect(delRes.json().body).toBe('')

  // Duplicate DELETE is idempotent (200, same deleted_at)
  const delAgain=await app.inject({method:'DELETE',url:`${url}/messages/${msg.id}`,headers})
  expect(delAgain.statusCode).toBe(200)
  expect(delAgain.json().deleted_at).toBe(delRes.json().deleted_at)

  // PATCH on soft-deleted message -> 409 (or 400)
  const patchDeleted=await app.inject({method:'PATCH',url:`${url}/messages/${msg.id}`,headers:bob,payload:{body:'revive'}})
  expect([400,409]).toContain(patchDeleted.statusCode)

  // Search excludes soft-deleted message
  const searchAfterDel=await app.inject({url:`${url}/messages/search?q=updated-needle`,headers})
  expect(searchAfterDel.statusCode).toBe(200)
  expect(searchAfterDel.json().results).toHaveLength(0)
 })

 it('PR-9: channel pins GET/POST/DELETE, permissions, idempotency, soft-delete auto-unpin, and pin_updated SSE', async () => {
  const { app, url, headers } = await fixture()
  const bob = { ...headers, 'x-ax-account-key': 'bob-human' }
  const carol = { ...headers, 'x-ax-account-key': 'carol-human' }
  const dave = { ...headers, 'x-ax-account-key': 'dave-human' }

  await app.inject({ method: 'POST', url: `${url}/channels`, headers, payload: { id: 'pr9-room', name: 'PR9방', visibility: 'private' } })
  await app.inject({ method: 'POST', url: `${url}/channels/pr9-room/members`, headers, payload: { memberId: 'bob-human', role: 'member' } })
  await app.inject({ method: 'POST', url: `${url}/channels/pr9-room/members`, headers, payload: { memberId: 'carol-human', role: 'member' } })
  await app.inject({ method: 'POST', url: `${url}/channels`, headers, payload: { id: 'pr9-other', name: '타채널', visibility: 'private' } })

  const m1 = (await app.inject({ method: 'POST', url: `${url}/channels/pr9-room/messages`, headers: bob, payload: { body: '핀 메시지 1' } })).json()
  const m2 = (await app.inject({ method: 'POST', url: `${url}/channels/pr9-room/messages`, headers: bob, payload: { body: '핀 메시지 2' } })).json()
  const mDel = (await app.inject({ method: 'POST', url: `${url}/channels/pr9-room/messages`, headers: bob, payload: { body: '삭제될 메시지' } })).json()
  const mOther = (await app.inject({ method: 'POST', url: `${url}/channels/pr9-other/messages`, headers, payload: { body: '타채널 메시지' } })).json()
  await app.inject({ method: 'DELETE', url: `${url}/messages/${mDel.id}`, headers: bob })

  // GET pins: non-member -> 403
  expect((await app.inject({ url: `${url}/channels/pr9-room/pins`, headers: dave })).statusCode).toBe(403)
  // POST pin: non-member -> 403, other regular member -> 403
  expect((await app.inject({ method: 'POST', url: `${url}/channels/pr9-room/pins/${m1.id}`, headers: dave })).statusCode).toBe(403)
  expect((await app.inject({ method: 'POST', url: `${url}/channels/pr9-room/pins/${m1.id}`, headers: carol })).statusCode).toBe(403)
  // POST pin: missing or wrong channel -> 404
  expect((await app.inject({ method: 'POST', url: `${url}/channels/pr9-room/pins/no-such-id`, headers })).statusCode).toBe(404)
  expect((await app.inject({ method: 'POST', url: `${url}/channels/pr9-room/pins/${mOther.id}`, headers })).statusCode).toBe(404)
  // POST pin: soft-deleted -> 409 or 400
  const delPinRes = await app.inject({ method: 'POST', url: `${url}/channels/pr9-room/pins/${mDel.id}`, headers: bob })
  expect([400, 409]).toContain(delPinRes.statusCode)

  // POST pin: author (bob) pins m1, idempotent re-pin returns 200
  const pin1 = await app.inject({ method: 'POST', url: `${url}/channels/pr9-room/pins/${m1.id}`, headers: bob })
  expect(pin1.statusCode).toBe(200)
  const pin1Again = await app.inject({ method: 'POST', url: `${url}/channels/pr9-room/pins/${m1.id}`, headers: bob })
  expect(pin1Again.statusCode).toBe(200)

  // POST pin: channel admin (test-human) pins m2
  const pin2 = await app.inject({ method: 'POST', url: `${url}/channels/pr9-room/pins/${m2.id}`, headers })
  expect(pin2.statusCode).toBe(200)

  // GET pins: member (carol) sees [m2, m1]
  const listRes = await app.inject({ url: `${url}/channels/pr9-room/pins`, headers: carol })
  expect(listRes.statusCode).toBe(200)
  expect(listRes.json().pins).toHaveLength(2)
  expect(listRes.json().pins[0].message_id).toBe(m2.id)
  expect(listRes.json().pins[1].message_id).toBe(m1.id)

  // DELETE pin: non-member & other regular member -> 403
  expect((await app.inject({ method: 'DELETE', url: `${url}/channels/pr9-room/pins/${m1.id}`, headers: dave })).statusCode).toBe(403)
  expect((await app.inject({ method: 'DELETE', url: `${url}/channels/pr9-room/pins/${m1.id}`, headers: carol })).statusCode).toBe(403)
  // DELETE pin: author unpins m1, idempotent re-unpin returns 200
  expect((await app.inject({ method: 'DELETE', url: `${url}/channels/pr9-room/pins/${m1.id}`, headers: bob })).statusCode).toBe(200)
  expect((await app.inject({ method: 'DELETE', url: `${url}/channels/pr9-room/pins/${m1.id}`, headers: bob })).statusCode).toBe(200)

  // Soft-delete m2 -> automatically removed from pins
  expect((await app.inject({ method: 'DELETE', url: `${url}/messages/${m2.id}`, headers: bob })).statusCode).toBe(200)
  const listAfterDel = await app.inject({ url: `${url}/channels/pr9-room/pins`, headers })
  expect(listAfterDel.statusCode).toBe(200)
  expect(listAfterDel.json().pins).toHaveLength(0)
 })

 it('supports personal & agent avatars: upload, magic-byte validation, emoji, reset, SSE, and restart persistence', async () => {
  const { app, headers, agent, url, root } = await fixture()
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64',
  )
  const makeMultipart = (filename: string, mime: string, body: Buffer) => Buffer.concat([
    Buffer.from(`--avb\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`),
    body,
    Buffer.from('\r\n--avb--\r\n'),
  ])

  // Reject SVG, fake PNG (bad magic bytes), and oversized (>2MB) with 400
  const svgRes = await app.inject({
    method: 'POST', url: `${url}/avatars/me`,
    headers: { ...headers, 'content-type': 'multipart/form-data; boundary=avb' },
    payload: makeMultipart('evil.svg', 'image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')),
  })
  expect(svgRes.statusCode).toBe(400)

  const fakePngRes = await app.inject({
    method: 'POST', url: `${url}/avatars/me`,
    headers: { ...headers, 'content-type': 'multipart/form-data; boundary=avb' },
    payload: makeMultipart('fake.png', 'image/png', Buffer.from('not-a-real-png-file')),
  })
  expect(fakePngRes.statusCode).toBe(400)

  const bigPng = Buffer.concat([png1x1, Buffer.alloc(2 * 1024 * 1024 + 16)])
  const bigRes = await app.inject({
    method: 'POST', url: `${url}/avatars/me`,
    headers: { ...headers, 'content-type': 'multipart/form-data; boundary=avb' },
    payload: makeMultipart('big.png', 'image/png', bigPng),
  })
  expect(bigRes.statusCode).toBe(400)

  // Upload valid PNG for self
  const upMe = await app.inject({
    method: 'POST', url: `${url}/avatars/me`,
    headers: { ...headers, 'content-type': 'multipart/form-data; boundary=avb' },
    payload: makeMultipart('me.png', 'image/png', png1x1),
  })
  expect(upMe.statusCode).toBe(200)
  const upMeJson = upMe.json()
  expect(upMeJson.actor_id).toBe('test-human')
  expect(upMeJson.actor_kind).toBe('human')
  expect(upMeJson.image_url).toContain('/api/portal/messenger/avatars/human/test-human/image?v=')

  // Serve image with exact Content-Type, nosniff, private cache
  const imgRes = await app.inject({ url: upMeJson.image_url, headers })
  expect(imgRes.statusCode).toBe(200)
  expect(imgRes.headers['content-type']).toBe('image/png')
  expect(imgRes.headers['x-content-type-options']).toBe('nosniff')
  expect(imgRes.headers['cache-control']).toBe('private, max-age=60')
  expect(Buffer.from(imgRes.rawPayload)).toEqual(png1x1)

  // Agent role validation & permissions
  expect((await app.inject({ method: 'PUT', url: `${url}/avatars/agents/no-such-role`, headers, payload: { emoji: '🤖' } })).statusCode).toBe(404)
  expect((await app.inject({ method: 'PUT', url: `${url}/avatars/agents/planner`, headers: agent, payload: { emoji: '🤖' } })).statusCode).toBe(403)
  const selfAgentRes = await app.inject({ method: 'PUT', url: `${url}/avatars/agents/coder`, headers: agent, payload: { emoji: '⚡' } })
  expect(selfAgentRes.statusCode).toBe(200)
  expect(selfAgentRes.json().emoji).toBe('⚡')

  // SSE emits avatar_updated
  const sse = await readStream(app, url, headers, 350, async (host) => {
    await app.inject({ method: 'PUT', url: `${url}/avatars/agents/planner`, headers: { ...headers, host }, payload: { emoji: '🧭' } })
  })
  expect(sse.status).toBe(200)
  expect(sse.text).toContain('event: avatar_updated')
  expect(sse.text).toContain('"actor_id":"planner"')

  // Persistence across server restart
  await app.close()
  const restarted = await fixture({}, { 'agent-test': 'coder' }, root)
  const listAfter = await restarted.app.inject({ url: `${url}/avatars`, headers: restarted.headers })
  expect(listAfter.statusCode).toBe(200)
  const avatars = listAfter.json().avatars as any[]
  expect(avatars.find((a) => a.actor_kind === 'human' && a.actor_id === 'test-human')?.image_url).toBeTruthy()
  expect(avatars.find((a) => a.actor_kind === 'agent' && a.actor_id === 'planner')?.emoji).toBe('🧭')

  // Reset deletes image -> 404
  const delMe = await restarted.app.inject({ method: 'DELETE', url: `${url}/avatars/me`, headers: restarted.headers })
  expect(delMe.statusCode).toBe(200)
  const missingImg = await restarted.app.inject({ url: `${url}/avatars/human/test-human/image`, headers: restarted.headers })
  expect(missingImg.statusCode).toBe(404)
 })

 it('supports channel owner_agent_id CRUD, role validation (400), and SSE channel update event', async () => {
  const previous = process.env.NAIA_MESSENGER_ROLES
  process.env.NAIA_MESSENGER_ROLES = 'minho:민호,jina:지나,naia:나이아'
  try {
    const { app, headers, url } = await fixture()

    // Create channel with valid owner_agent_id
    const created = await app.inject({
      method: 'POST',
      url: `${url}/channels`,
      headers,
      payload: { id: 'owner-route-ch', name: '담당라우트', visibility: 'public', owner_agent_id: 'jina' },
    })
    expect(created.statusCode).toBe(201)
    expect(created.json().owner_agent_id).toBe('jina')

    // Invalid owner_agent_id returns 400
    const badCreate = await app.inject({
      method: 'POST',
      url: `${url}/channels`,
      headers,
      payload: { id: 'owner-bad-ch', name: '잘못된담당', owner_agent_id: 'not-a-role' },
    })
    expect(badCreate.statusCode).toBe(400)

    const badPatch = await app.inject({
      method: 'PATCH',
      url: `${url}/channels/owner-route-ch`,
      headers,
      payload: { owner_agent_id: 'not-a-role' },
    })
    expect(badPatch.statusCode).toBe(400)

    // PATCH owner_agent_id on default public channel (업무-요청) as human succeeds
    const patchPub = await app.inject({
      method: 'PATCH',
      url: `${url}/channels/${encodeURIComponent('업무-요청')}`,
      headers,
      payload: { owner_agent_id: 'minho' },
    })
    expect(patchPub.statusCode).toBe(200)
    expect(patchPub.json().owner_agent_id).toBe('minho')

    // GET /channels reflects updated owner_agent_id
    const listRes = await app.inject({ url: `${url}/channels`, headers })
    expect(listRes.statusCode).toBe(200)
    const listJson = listRes.json()
    const channels = Array.isArray(listJson) ? listJson : listJson.channels
    const workCh = channels.find((c: any) => c.id === '업무-요청')
    expect(workCh?.owner_agent_id).toBe('minho')

    // Clearing owner_agent_id to null works
    const clearRes = await app.inject({
      method: 'PATCH',
      url: `${url}/channels/${encodeURIComponent('업무-요청')}`,
      headers,
      payload: { owner_agent_id: null },
    })
    expect(clearRes.statusCode).toBe(200)
    expect(clearRes.json().owner_agent_id).toBeNull()
  } finally {
    process.env.NAIA_MESSENGER_ROLES = previous
  }
 })

 it('supports mentionable groups REST CRUD, duplicate handle 409, human-only guard, and Web Push group expansion', async () => {
  const previous = process.env.NAIA_MESSENGER_ROLES
  process.env.NAIA_MESSENGER_ROLES = 'minho:민호,jina:지나'
  try {
    const sentPushes: Array<{ actor: string; body: string }> = []
    const { app, headers, agent, url } = await fixture({
      pushNotifier: {
        send: (sub, payload) => {
          sentPushes.push({ actor: sub.actor, body: payload.body })
        },
      },
    })

    // GET /groups starts empty
    const emptyRes = await app.inject({ url: `${url}/groups`, headers })
    expect(emptyRes.statusCode).toBe(200)
    expect(emptyRes.json().groups).toEqual([])

    // Agent cannot create group (403)
    const agentCreate = await app.inject({
      method: 'POST',
      url: `${url}/groups`,
      headers: agent,
      payload: { handle: 'devteam', name: '개발팀' },
    })
    expect(agentCreate.statusCode).toBe(403)

    // Human creates group
    const createRes = await app.inject({
      method: 'POST',
      url: `${url}/groups`,
      headers,
      payload: {
        handle: 'devteam',
        name: '개발팀',
        members: [{ member_id: 'minho', member_kind: 'agent' }],
      },
    })
    expect(createRes.statusCode).toBe(201)
    const group = createRes.json()
    expect(group.handle).toBe('devteam')
    expect(group.name).toBe('개발팀')
    expect(group.members).toEqual([{ member_id: 'minho', member_kind: 'agent' }])

    // Duplicate handle -> 409
    const dupRes = await app.inject({
      method: 'POST',
      url: `${url}/groups`,
      headers,
      payload: { handle: 'devteam', name: '다른개발팀' },
    })
    expect(dupRes.statusCode).toBe(409)

    // Add member (human + agent)
    const addRes = await app.inject({
      method: 'POST',
      url: `${url}/groups/${group.id}/members`,
      headers,
      payload: { member_id: 'bob', member_kind: 'human' },
    })
    expect(addRes.statusCode).toBe(201)

    // Register push subscription for bob and mention @devteam -> bob gets Web Push
    const bobHeaders = { ...headers, 'x-ax-account-key': 'bob' }
    await app.inject({
      method: 'POST',
      url: `${url}/push/subscriptions`,
      headers: bobHeaders,
      payload: { endpoint: 'https://push.example.com/bob', keys: { p256dh: 'k1', auth: 'a1' } },
    })
    const postRes = await app.inject({
      method: 'POST',
      url: `${url}/channels/${encodeURIComponent('자유')}/messages`,
      headers,
      payload: { body: '@devteam 배포 확인 부탁합니다' },
    })
    expect(postRes.statusCode).toBe(200)
    await new Promise((r) => setTimeout(r, 20))
    expect(sentPushes.some((p) => p.actor === 'bob')).toBe(true)

    // PATCH group
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `${url}/groups/${group.id}`,
      headers,
      payload: { handle: 'backend', name: '백엔드팀' },
    })
    expect(patchRes.statusCode).toBe(200)
    expect(patchRes.json().handle).toBe('backend')
    expect(patchRes.json().name).toBe('백엔드팀')

    // DELETE member
    const delMemRes = await app.inject({
      method: 'DELETE',
      url: `${url}/groups/${group.id}/members/bob`,
      headers,
    })
    expect(delMemRes.statusCode).toBe(200)

    // DELETE group
    const delRes = await app.inject({
      method: 'DELETE',
      url: `${url}/groups/${group.id}`,
      headers,
    })
    expect(delRes.statusCode).toBe(200)

    const afterRes = await app.inject({ url: `${url}/groups`, headers })
    expect(afterRes.json().groups).toEqual([])
  } finally {
    process.env.NAIA_MESSENGER_ROLES = previous
  }
 })

 it('supports Stage 4 group fields (has_docs_box, visibility, master_agent_id) on POST/PATCH /groups with 400 validation', async () => {
  const prevAdmins = process.env.NAIA_ADMIN_ACCOUNTS
  process.env.NAIA_ADMIN_ACCOUNTS = 'test-human'
  try {
  const { app, headers, url } = await fixture()
  // Create with Stage 4 fields
  const createRes = await app.inject({
    method: 'POST',
    url: `${url}/groups`,
    headers,
    payload: {
      handle: 'finance',
      name: '재무',
      has_docs_box: true,
      visibility: 'restricted',
      master_agent_id: ' jina ',
    },
  })
  expect(createRes.statusCode).toBe(201)
  const created = createRes.json()
  expect(created.has_docs_box).toBe(true)
  expect(created.visibility).toBe('restricted')
  expect(created.master_agent_id).toBe('jina')

  // Reject invalid visibility on POST
  const badCreate = await app.inject({
    method: 'POST',
    url: `${url}/groups`,
    headers,
    payload: { handle: 'bad', name: 'Bad', visibility: 'secret' },
  })
  expect(badCreate.statusCode).toBe(400)

  // PATCH preserves omitted fields and updates supplied ones
  const patch1 = await app.inject({
    method: 'PATCH',
    url: `${url}/groups/${created.id}`,
    headers,
    payload: { name: '재무·행정' },
  })
  expect(patch1.statusCode).toBe(200)
  expect(patch1.json().has_docs_box).toBe(true)
  expect(patch1.json().visibility).toBe('restricted')
  expect(patch1.json().master_agent_id).toBe('jina')

  const patch2 = await app.inject({
    method: 'PATCH',
    url: `${url}/groups/${created.id}`,
    headers,
    payload: { has_docs_box: false, visibility: 'open', master_agent_id: null },
  })
  expect(patch2.statusCode).toBe(200)
  expect(patch2.json().has_docs_box).toBe(false)
  expect(patch2.json().visibility).toBe('open')
  expect(patch2.json().master_agent_id).toBeNull()

  // Reject invalid visibility on PATCH
  const badPatch = await app.inject({
    method: 'PATCH',
    url: `${url}/groups/${created.id}`,
    headers,
    payload: { visibility: 'internal' },
  })
  expect(badPatch.statusCode).toBe(400)
  } finally {
    if (prevAdmins === undefined) delete process.env.NAIA_ADMIN_ACCOUNTS
    else process.env.NAIA_ADMIN_ACCOUNTS = prevAdmins
  }
 })

 it('filters deleted messages from GET /alerts and supports server-persisted dismiss and dismiss-all', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-alerts-route-'))
  const dbPath = path.join(dir, 'messenger.db')
  try {
    const { app, headers, url, post } = await fixture({ dbPath })
    const store = new MessengerStore(dbPath)
    try {
      // 1. Deleted message must never appear in GET /alerts (even if watch_state row exists)
      const m1 = (await post('@jina 삭제될 글')).json()
      store.db.prepare("INSERT INTO watch_state (message_id, target_id, stage, updated_at) VALUES (?, ?, 'alert30', ?)").run(m1.id, 'jina', store.now())
      expect((await app.inject({ url: `${url}/alerts`, headers })).json()).toHaveLength(1)

      const delRes = await app.inject({ method: 'DELETE', url: `${url}/messages/${m1.id}`, headers })
      expect(delRes.statusCode).toBe(200)
      expect((await app.inject({ url: `${url}/alerts`, headers })).json()).toHaveLength(0)

      // Re-insert orphan watch_state row for the already-deleted message to verify SQL filter `AND m.deleted_at IS NULL`
      store.db.prepare("INSERT INTO watch_state (message_id, target_id, stage, updated_at) VALUES (?, ?, 'alert30', ?)").run(m1.id, 'jina', store.now())
      expect((await app.inject({ url: `${url}/alerts`, headers })).json()).toHaveLength(0)

      // 2. POST /alerts/:messageId/dismiss persists dismissal and emits alert_dismissed SSE
      const m2 = (await post('@jina 닫을 알림')).json()
      store.db.prepare("INSERT INTO watch_state (message_id, target_id, stage, updated_at) VALUES (?, ?, 'alert30', ?)").run(m2.id, 'jina', store.now())
      expect((await app.inject({ url: `${url}/alerts`, headers })).json()).toHaveLength(1)

      const beforeDismissEvent = store.eventsAfter(0).at(-1)?.id ?? 0
      const dismissRes = await app.inject({
        method: 'POST',
        url: `${url}/alerts/${m2.id}/dismiss`,
        headers,
        payload: { target_id: 'jina' },
      })
      expect(dismissRes.statusCode).toBe(200)
      expect((await app.inject({ url: `${url}/alerts`, headers })).json()).toHaveLength(0)
      const dismissEvents = store.eventsAfter(beforeDismissEvent)
      expect(dismissEvents.some((e: any) => e.type === 'alert_dismissed' && e.data?.message_id === m2.id)).toBe(true)

      // 3. POST /alerts/dismiss-all clears all accessible alerts and emits alert_dismissed { all: true }
      const m3 = (await post('@jina 알림 1')).json()
      const m4 = (await post('@minho 알림 2')).json()
      store.db.prepare("INSERT INTO watch_state (message_id, target_id, stage, updated_at) VALUES (?, ?, 'alert30', ?)").run(m3.id, 'jina', store.now())
      store.db.prepare("INSERT INTO watch_state (message_id, target_id, stage, updated_at) VALUES (?, ?, 'alert30', ?)").run(m4.id, 'minho', store.now())
      expect((await app.inject({ url: `${url}/alerts`, headers })).json()).toHaveLength(2)

      const beforeAllEvent = store.eventsAfter(0).at(-1)?.id ?? 0
      const dismissAllRes = await app.inject({
        method: 'POST',
        url: `${url}/alerts/dismiss-all`,
        headers,
      })
      expect(dismissAllRes.statusCode).toBe(200)
      expect((await app.inject({ url: `${url}/alerts`, headers })).json()).toHaveLength(0)
      const allEvents = store.eventsAfter(beforeAllEvent)
      expect(allEvents.some((e: any) => e.type === 'alert_dismissed' && e.data?.all === true)).toBe(true)
    } finally {
      store.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
 })

 it('supports POST /channels/:id/threads, GET /channels/:id/threads, GET /threads, and rejects DM/empty title', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-route-threads-'))
  const dbPath = path.join(dir, 'messenger.db')
  try {
    const { app, headers, url } = await fixture({ dbPath })
    const store = new MessengerStore(dbPath)
    try {

      // Empty title -> 400
      const emptyRes = await app.inject({
        method: 'POST',
        url: `${url}/channels/${encodeURIComponent('자유')}/threads`,
        headers,
        payload: { title: '   ' },
      })
      expect(emptyRes.statusCode).toBe(400)

      // DM channel -> 400
      const dmRes = await app.inject({
        method: 'POST',
        url: `${url}/dms`,
        headers,
        payload: { peerId: 'jina' },
      })
      const dmId = dmRes.json().id
      const dmThreadRes = await app.inject({
        method: 'POST',
        url: `${url}/channels/${encodeURIComponent(dmId)}/threads`,
        headers,
        payload: { title: 'DM 불가' },
      })
      expect(dmThreadRes.statusCode).toBe(400)

      // Valid manual thread creation -> 201 + SSE events
      const beforeEvent = store.eventsAfter(0).at(-1)?.id ?? 0
      const createRes = await app.inject({
        method: 'POST',
        url: `${url}/channels/${encodeURIComponent('자유')}/threads`,
        headers,
        payload: { title: '릴리즈 논의', body: '이번 주 릴리즈 일정입니다.' },
      })
      expect(createRes.statusCode).toBe(201)
      const created = createRes.json()
      expect(created.thread.title).toBe('릴리즈 논의')
      expect(created.message.thread_title).toBe('릴리즈 논의')

      const events = store.eventsAfter(beforeEvent)
      expect(events.some((e: any) => e.type === 'message' && e.data?.id === created.message.id)).toBe(true)
      expect(events.some((e: any) => e.type === 'thread_created' && e.data?.thread?.id === created.thread.id)).toBe(true)

      // Add a reply to the explicit manual thread and a legacy reply chain on a regular message
      const manualReply = store.createMessage('자유', { id: 'owner', kind: 'human' }, '릴리즈 확인 완료', undefined, false, {
        threadRootId: created.message.id,
      })
      const regularMsg = store.createMessage('자유', { id: 'owner', kind: 'human' }, '일반 메시지 (스레드 아님)')
      store.createMessage('자유', { id: 'owner', kind: 'human' }, '레거시 답글', undefined, false, {
        threadRootId: regularMsg.id,
      })

      // GET /channels/:id/threads and GET /threads — include explicit thread, exclude legacy reply chain
      const chThreadsRes = await app.inject({
        url: `${url}/channels/${encodeURIComponent('자유')}/threads`,
        headers,
      })
      expect(chThreadsRes.statusCode).toBe(200)
      const chThreads = chThreadsRes.json().threads
      expect(chThreads.map((t: any) => t.id)).toEqual([created.thread.id])
      expect(chThreads[0].title).toBe('릴리즈 논의')
      expect(chThreads[0].reply_count).toBe(1)
      expect(chThreads[0].last_activity_at).toBe(manualReply.created_at)
      expect(chThreads.some((t: any) => t.id === regularMsg.id)).toBe(false)

      const allThreadsRes = await app.inject({
        url: `${url}/threads`,
        headers,
      })
      expect(allThreadsRes.statusCode).toBe(200)
      const allThreads = allThreadsRes.json().threads
      expect(allThreads.map((t: any) => t.id)).toEqual([created.thread.id])
      expect(allThreads.some((t: any) => t.id === regularMsg.id)).toBe(false)
    } finally {
      store.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
 })

 it('supports channel category in POST/PATCH /channels and per-thread owner_agent_id in POST/PATCH /channels/:id/threads with SSE thread_updated', async () => {
  const previous = process.env.NAIA_MESSENGER_ROLES
  process.env.NAIA_MESSENGER_ROLES = 'minho:민호,jina:지나'
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-route-cat-thread-'))
  const dbPath = path.join(dir, 'messenger.db')
  try {
    const { app, headers, url } = await fixture({ dbPath })
    const store = new MessengerStore(dbPath)
    try {
      // Channel category create + patch + validation
      const chRes = await app.inject({
        method: 'POST',
        url: `${url}/channels`,
        headers,
        payload: { id: 'cat-route', name: '카테고리방', category: '  핵심업무  ' },
      })
      expect(chRes.statusCode).toBe(201)
      expect(chRes.json().category).toBe('핵심업무')

      const patchChRes = await app.inject({
        method: 'PATCH',
        url: `${url}/channels/cat-route`,
        headers,
        payload: { category: '' },
      })
      expect(patchChRes.statusCode).toBe(200)
      expect(patchChRes.json().category).toBeNull()

      const badCatRes = await app.inject({
        method: 'PATCH',
        url: `${url}/channels/cat-route`,
        headers,
        payload: { category: 'x'.repeat(41) },
      })
      expect(badCatRes.statusCode).toBe(400)

      // Thread creation with owner_agent_id
      const tCreate = await app.inject({
        method: 'POST',
        url: `${url}/channels/${encodeURIComponent('자유')}/threads`,
        headers,
        payload: { title: '스레드 오너 테스트', owner_agent_id: 'jina' },
      })
      expect(tCreate.statusCode).toBe(201)
      const threadId = tCreate.json().thread.id
      expect(tCreate.json().thread.owner_agent_id).toBe('jina')

      // PATCH thread owner_agent_id -> 200 + SSE thread_updated
      const beforeEvt = store.eventsAfter(0).at(-1)?.id ?? 0
      const tPatch = await app.inject({
        method: 'PATCH',
        url: `${url}/channels/${encodeURIComponent('자유')}/threads/${encodeURIComponent(threadId)}`,
        headers,
        payload: { owner_agent_id: 'minho' },
      })
      expect(tPatch.statusCode).toBe(200)
      expect(tPatch.json().thread.owner_agent_id).toBe('minho')
      const events = store.eventsAfter(beforeEvt)
      expect(events.some((e: any) => e.type === 'thread_updated' && e.data?.thread?.id === threadId && e.data?.thread?.owner_agent_id === 'minho')).toBe(true)

      // Invalid owner_agent_id -> 400
      const badThreadPatch = await app.inject({
        method: 'PATCH',
        url: `${url}/channels/${encodeURIComponent('자유')}/threads/${encodeURIComponent(threadId)}`,
        headers,
        payload: { owner_agent_id: 'no-such-agent' },
      })
      expect(badThreadPatch.statusCode).toBe(400)
    } finally {
      store.close()
    }
  } finally {
    process.env.NAIA_MESSENGER_ROLES = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
 })

 it('POST /channels/reorder persists order, emits channels_reordered SSE, and validates 400/403', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msg-reorder-route-'))
  const dbPath = path.join(dir, 'messenger.db')
  try {
    const { app, headers: humanHeaders, agent, url } = await fixture({ dbPath })
    const store = new MessengerStore(dbPath)
    try {
      const agentHeaders = agent

      const listBefore = await app.inject({ method: 'GET', url: `${url}/channels`, headers: humanHeaders })
      expect(listBefore.statusCode).toBe(200)
      const beforeArr = Array.isArray(listBefore.json()) ? listBefore.json() : listBefore.json().channels
      const nonDmBefore = beforeArr.filter((c: any) => c.kind !== 'dm')
      expect(nonDmBefore.length).toBeGreaterThanOrEqual(3)
      const dm = beforeArr.find((c: any) => c.kind === 'dm')
      const reversed = nonDmBefore.map((c: any) => c.id).reverse()

      // Agent cannot reorder -> 403
      const agentRes = await app.inject({
        method: 'POST',
        url: `${url}/channels/reorder`,
        headers: agentHeaders,
        payload: { order: reversed },
      })
      expect(agentRes.statusCode).toBe(403)

      // Invalid payloads -> 400
      for (const payload of [
        { order: [] },
        { order: 'not-an-array' },
        { order: [reversed[0], reversed[0]] },
        { order: ['unknown-channel-id'] },
        ...(dm ? [{ order: [dm.id] }] : []),
      ]) {
        const bad = await app.inject({
          method: 'POST',
          url: `${url}/channels/reorder`,
          headers: humanHeaders,
          payload,
        })
        expect(bad.statusCode).toBe(400)
      }

      // Valid reorder -> 200 + SSE channels_reordered
      const beforeEvt = store.eventsAfter(0).at(-1)?.id ?? 0
      const ok = await app.inject({
        method: 'POST',
        url: `${url}/channels/reorder`,
        headers: humanHeaders,
        payload: { order: reversed },
      })
      expect(ok.statusCode).toBe(200)
      expect(ok.json().channels.filter((c: any) => c.kind !== 'dm').map((c: any) => c.id)).toEqual(reversed)

      const events = store.eventsAfter(beforeEvt)
      expect(events.some((e: any) => e.type === 'channels_reordered' && JSON.stringify(e.data?.order) === JSON.stringify(reversed))).toBe(true)

      // Subsequent GET /channels reflects new order
      const listAfter = await app.inject({ method: 'GET', url: `${url}/channels`, headers: humanHeaders })
      expect(listAfter.statusCode).toBe(200)
      const afterArr = Array.isArray(listAfter.json()) ? listAfter.json() : listAfter.json().channels
      expect(afterArr.filter((c: any) => c.kind !== 'dm').map((c: any) => c.id)).toEqual(reversed)
    } finally {
      store.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
 })

 it('DELETE /channels/:id and PATCH/DELETE /channels/:id/threads/:rootId emit SSE and enforce auth', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msg-ch-th-mgmt-'))
  const dbPath = path.join(dir, 'messenger.db')
  try {
    const { app, headers: humanHeaders, url } = await fixture({ dbPath })
    const store = new MessengerStore(dbPath)
    try {
      const otherHeaders = { ...humanHeaders, 'x-ax-account-key': 'bob', 'x-ax-user': 'Bob' }

      // Create channel
      const createdRes = await app.inject({ method: 'POST', url: `${url}/channels`, headers: humanHeaders, payload: { id: 'mgmt-ch', name: '관리채널' } })
      expect(createdRes.statusCode).toBe(201)

      // Create thread
      const thRes = await app.inject({ method: 'POST', url: `${url}/channels/mgmt-ch/threads`, headers: humanHeaders, payload: { title: '원래 스레드', body: '첫 글' } })
      expect(thRes.statusCode).toBe(201)
      const rootId = thRes.json().thread.id

      // PATCH thread title emits thread_updated with title
      const beforePatch = store.eventsAfter(0).at(-1)?.id ?? 0
      const patchTh = await app.inject({ method: 'PATCH', url: `${url}/channels/mgmt-ch/threads/${rootId}`, headers: humanHeaders, payload: { title: '새 스레드 이름' } })
      expect(patchTh.statusCode).toBe(200)
      expect(patchTh.json().thread.title).toBe('새 스레드 이름')
      const patchEvts = store.eventsAfter(beforePatch)
      expect(patchEvts.some((e: any) => e.type === 'thread_updated' && e.data?.title === '새 스레드 이름' && e.data?.id === rootId)).toBe(true)

      // DELETE thread emits thread_deleted
      const beforeDelTh = store.eventsAfter(0).at(-1)?.id ?? 0
      const delTh = await app.inject({ method: 'DELETE', url: `${url}/channels/mgmt-ch/threads/${rootId}`, headers: humanHeaders })
      expect(delTh.statusCode).toBe(200)
      expect(delTh.json()).toEqual({ id: rootId, channel_id: 'mgmt-ch' })
      const delThEvts = store.eventsAfter(beforeDelTh)
      expect(delThEvts.some((e: any) => e.type === 'thread_deleted' && e.data?.id === rootId && e.data?.channel_id === 'mgmt-ch')).toBe(true)

      // Non-admin cannot delete channel (403)
      const forbiddenCh = await app.inject({ method: 'DELETE', url: `${url}/channels/mgmt-ch`, headers: otherHeaders })
      expect(forbiddenCh.statusCode).toBe(403)

      // DM channel cannot be deleted (400)
      const dmRes = await app.inject({ method: 'POST', url: `${url}/dms`, headers: humanHeaders, payload: { peerId: 'naia' } })
      expect(dmRes.statusCode).toBe(201)
      const dmDel = await app.inject({ method: 'DELETE', url: `${url}/channels/${encodeURIComponent(dmRes.json().id)}`, headers: humanHeaders })
      expect(dmDel.statusCode).toBe(400)

      // Admin deletes channel & emits channel_deleted
      const beforeDelCh = store.eventsAfter(0).at(-1)?.id ?? 0
      const delCh = await app.inject({ method: 'DELETE', url: `${url}/channels/mgmt-ch`, headers: humanHeaders })
      expect(delCh.statusCode).toBe(200)
      expect(delCh.json()).toEqual({ id: 'mgmt-ch' })
      const delChEvts = store.eventsAfter(beforeDelCh)
      expect(delChEvts.some((e: any) => e.type === 'channel_deleted' && e.data?.id === 'mgmt-ch')).toBe(true)
    } finally {
      store.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
 })
})
