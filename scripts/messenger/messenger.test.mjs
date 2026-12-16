import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient, watch, validateApproval, APPROVAL_OLD_FORM_WARNING } from './msg.mjs';
import { KST_FUTURE_STAMP_GUIDE, LOCAL_PATH_GUIDE, UTC_TIME_GUIDE, bodyMentionIds, hasLocalPathToken } from './post-guard.mjs';
import { updateTokens, hashToken } from './issue-agent-token.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setup } from './setup.mjs';
// Fixture roles; a real install names its own in NAIA_MESSENGER_ROLES (default: naia).
process.env.NAIA_MESSENGER_ROLES = 'coder,planner,reviewer,writer,naia,designer'
const temporary = () => mkdtempSync(join(tmpdir(),'messenger-test-'));
test('approval original checks and tables', () => {
 const valid='1. 제목: [배포] 조치\n2. 요약: 승인 부탁합니다\n3. 문서: https://dashboard.example.com/d/test\n4. 승인 코드 (다음 글)';
 assert.doesNotThrow(()=>validateApproval(valid,'업무-요청'));
 assert.throws(()=>validateApproval(valid,'자유'),/업무-요청/);
 assert.throws(()=>validateApproval('승인 부탁합니다','업무-요청'),/양식 아님/);
 assert.doesNotThrow(()=>validateApproval('| 이름 | 값 |\n|---|---|\n| 하나 | 둘 |','자유'));
});
test('approval document: first 3. 문서 line only, pinned to NAIA_DASHBOARD_PUBLIC_URL, closed when it is not an https origin', () => {
 const form=(doc)=>`1. 제목: [배포] 조치\n2. 요약: 승인 부탁합니다\n${doc}\n4. 승인 코드 (다음 글)`;
 const pinned={NAIA_DASHBOARD_PUBLIC_URL:'https://dashboard.example.com/'};
 assert.doesNotThrow(()=>validateApproval(form('3. 문서: https://dashboard.example.com/d/a1'),'업무-요청',pinned));
 assert.throws(()=>validateApproval(form('3. 문서: https://evil.test/d/a1'),'업무-요청',pinned),/양식 아님/);
 assert.throws(()=>validateApproval(form('3. 문서: https://evil.test/login\n3. 문서: https://dashboard.example.com/d/a1'),'업무-요청',pinned),/양식 아님/);
 assert.throws(()=>validateApproval(form('3. 문서: https://evil.test/login\n3. 문서: https://dashboard.example.com/d/a1'),'업무-요청',{}),/양식 아님/);
 assert.doesNotThrow(()=>validateApproval(form('3. 문서: https://any.example/d/a1'),'업무-요청',{}));
 for (const bad of ['http://localhost:3242','https://dashboard.example.com/sub'])
  assert.throws(()=>validateApproval(form('3. 문서: https://evil.test/d/x'),'업무-요청',{NAIA_DASHBOARD_PUBLIC_URL:bad}),/양식 아님/);
});
test('tokens store hashes only, rotate/revoke, no accidental replacement', () => {
 const file=join(temporary(),'tokens.json'); const first=updateTokens(file,'issue','tester');
 assert.equal(JSON.parse(readFileSync(file))[hashToken(first)],'tester'); assert.ok(!readFileSync(file,'utf8').includes(first));
 assert.throws(()=>updateTokens(file,'issue','tester'),/이미/);
 const second=updateTokens(file,'rotate','tester'); assert.notEqual(first,second); assert.equal(JSON.parse(readFileSync(file))[hashToken(first)],undefined);
 updateTokens(file,'revoke','tester'); assert.deepEqual(JSON.parse(readFileSync(file)),{});
});
test('token issuer accepts only role names the server accepts', () => {
 const file=join(temporary(),'tokens.json');
 for (const role of ['리뷰어','Planner','1alpha','-a','a'.repeat(65),'a b']) assert.throws(()=>updateTokens(file,'issue',role),/역할 이름/);
 for (const role of ['planner','role_2','a-b','a'.repeat(64)]) assert.ok(updateTokens(file,'issue',role));
});
test('fake HTTP server post/read/react/attachments and reconnect filtered SSE', async t => {
 let reconnect=0, lastEvent, uploaded='', posted; const received=[];
 const server=createServer(async(req,res)=>{
  assert.equal(req.headers['x-ax-agent-token'],'test-only');
  const url=new URL(req.url,'http://localhost'); const path=url.pathname.replace('/api/portal/messenger','');
  if(path==='/stream') {
   reconnect++; lastEvent=req.headers['last-event-id']; res.writeHead(200,{'Content-Type':'text/event-stream'});
   if(reconnect===1) { res.write('id: 0\r'); await new Promise(r=>setTimeout(r,5)); res.write('\ndata: {"body":"@other ignore"}\r\n\r'); await new Promise(r=>setTimeout(r,5)); res.write('\n'); return res.end('id: 1\nevent: message\ndata: {"id":"m1","body":"@other 무시"}\n\nid: 2\nevent: message\ndata: {"id":"m2","body":"@tester 첫째"}\n\n'); }
   res.end('id: 2\nevent: message\ndata: {"id":"m2","body":"@tester 첫째"}\n\nid: 3\nevent: message\ndata: {"id":"m3","body":"@tester-more 무시"}\n\nid: 4\nevent: message\ndata: {"id":"m4","body":"안녕 @tester 둘째"}\n\n'); return;
  }
  let body=''; for await (const chunk of req) body+=chunk;
  res.setHeader('Content-Type','application/json');
  if(path==='/channels') return res.end(JSON.stringify([{id:'c',name:'자유'}]));
  if(path==='/channels/c/messages' && req.method==='POST') {posted=JSON.parse(body); return res.end(JSON.stringify({id:'new',...posted}));}
  if(path==='/channels/c/messages') {
   const page=url.searchParams.has('before') ? [{id:'000',body:'old'}] : Array.from({length:50},(_,i)=>({id:String(100-i).padStart(3,'0'),body:'hello'}));
   return res.end(JSON.stringify({messages:page}));
  }
  if(path==='/messages/new/reactions') {res.statusCode=204;return res.end();}
  if(path==='/attachments') {assert.equal(url.searchParams.get('message_id'),'new');uploaded=body; return res.end('{"id":"file"}');}
  res.statusCode=404;res.end('{}');
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
 const client=createClient({url:`http://127.0.0.1:${server.address().port}`,token:'test-only'});
 const dir=temporary(),file=join(dir,'body.md'),attachment=join(dir,'note.txt');writeFileSync(file,'| 표 | 허용 |');writeFileSync(attachment,'attached');
 const message=await client.post('자유','-',file,[attachment]);assert.equal(message.id,'new');assert.equal(posted.reply_to_id,undefined);assert.doesNotMatch(uploaded,/name="message_id"/);assert.match(uploaded,/attached/);
 await client.post('c','parent',file);assert.equal(posted.reply_to_id,'parent');
 assert.equal((await client.read('c','050')).length,50);assert.equal(await client.react('new','👍'),null);
 const controller=new AbortController(); const timeout=setTimeout(()=>controller.abort(),3000);
 await watch(client,{role:'tester',signal:controller.signal,reconnectMs:5,output:line=>{received.push(JSON.parse(line));if(received.length===2)controller.abort();}});clearTimeout(timeout);
 assert.equal(reconnect,2);assert.equal(lastEvent,'2');assert.deepEqual(received.map(m=>m.id),['m2','m4']);
});
test('setup twice preserves rows and tokens using core-compatible schema', async()=>{
 const root=temporary(),lines=[];const options={root,env:{NAIA_MESSENGER_URL:'http://localhost:5678'},roles:['tester'],output:line=>lines.push(line)};
 const first=await setup(options);const tokens=readFileSync(first.tokenFile,'utf8');const {DatabaseSync}=await import('node:sqlite');const seeded=new DatabaseSync(first.dbFile);seeded.prepare("INSERT INTO messages(id,channel_id,author_id,author_kind,body,created_at) VALUES(?,?,?,?,?,?)").run('saved','자유','person','human','keep me',Date.now());seeded.close();const second=await setup(options);
 assert.deepEqual(first,second);assert.equal(readFileSync(first.tokenFile,'utf8'),tokens);assert.equal(lines.filter(l=>l.startsWith('tester:')).length,1);
 const db=new DatabaseSync(first.dbFile);assert.equal(db.prepare('SELECT body FROM messages WHERE id=?').get('saved').body,'keep me');assert.equal(db.prepare('SELECT count(*) AS n FROM channels').get().n,3);assert.equal(db.prepare("SELECT type FROM pragma_table_info('messages') WHERE name='created_at'").get().type,'INTEGER');assert.equal(db.prepare("SELECT [notnull] AS required FROM pragma_table_info('attachments') WHERE name='message_id'").get().required,0);db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?,?)').run('unlinked',null,'test.txt','text/plain',1,'hash','test');assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='channel_members'").get());db.close();
 assert.equal(lines.at(-1),'http://localhost:5678/messages 를 여세요');
});

test('setup creates kind columns for members, reactions and read cursors like the server', async()=>{
 const {dbFile}=await setup({root:temporary(),env:{},roles:[],output:()=>{}});const {DatabaseSync}=await import('node:sqlite');const db=new DatabaseSync(dbFile);
 const key=table=>db.prepare(`SELECT name FROM pragma_table_info('${table}') WHERE pk>0 ORDER BY pk`).all().map(r=>r.name);
 assert.deepEqual(key('channel_members'),['channel_id','member_id','member_kind']);
 assert.deepEqual(key('reactions'),['message_id','author_id','author_kind','emoji']);
 assert.deepEqual(key('read_cursors'),['channel_id','reader_id','reader_kind']);
 db.close();
});

test('CLI token file and environment precedence; rejects wrong arity', async t => {
 const headers=[];const server=createServer((req,res)=>{headers.push(req.headers['x-ax-agent-token']);res.setHeader('Content-Type','application/json');res.end('[]');});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
 const file=join(temporary(),'token.txt');writeFileSync(file,'from-file\n');
 const invoke=(args,token)=>new Promise(resolve=>{const child=spawn(process.execPath,[fileURLToPath(new URL('./msg.mjs',import.meta.url)),...args],{env:{PATH:process.env.PATH,NAIA_MESSENGER_URL:`http://127.0.0.1:${server.address().port}`,...(token ? {NAIA_MESSENGER_TOKEN:token} : {})}});let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);child.on('close',code=>resolve({code,stdout,stderr}));});
 assert.equal((await invoke(['channels','--token-file',file])).code,0);
 assert.equal((await invoke(['channels','--token-file',file],'from-env')).code,0);
 assert.deepEqual(headers,['from-file','from-env']);
 const bad=await invoke(['react','one'],'from-env');assert.equal(bad.code,1);assert.match(bad.stderr,/msg.mjs/);assert.equal(headers.length,2);
});

test('watch accepts CR-only events and flushes final split CR delimiter', async()=>{
 const controller=new AbortController(),received=[];
 const encoder=new TextEncoder();
 const chunks=['id: cr1\revent: message\rdata: {"id":"cr1","body":"@tester 첫 글"}\r\rid: cr2\revent: message\rdata: {"id":"cr2","body":"@tester 끝 글"}\r','\r'];
 const client={request:async()=>({body:(async function*(){for(const chunk of chunks)yield encoder.encode(chunk);})()})};
 const timeout=setTimeout(()=>controller.abort(),1000);
 await watch(client,{role:'tester',signal:controller.signal,reconnectMs:5,output:line=>{received.push(JSON.parse(line));if(received.length===2)controller.abort();}});
 clearTimeout(timeout);assert.deepEqual(received.map(m=>m.id),['cr1','cr2']);
});

test('CLI executes main() when invoked via a symlink', async t => {
 const server=createServer((req,res)=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify([{id:'c',name:'자유'}]));});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
 const link=join(temporary(),'msg-link.mjs');
 symlinkSync(fileURLToPath(new URL('./msg.mjs',import.meta.url)),link);
 const res=await new Promise(resolve=>{const child=spawn(process.execPath,[link,'channels'],{env:{PATH:process.env.PATH,NAIA_MESSENGER_URL:`http://127.0.0.1:${server.address().port}`,NAIA_MESSENGER_TOKEN:'test-only'}});let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);child.on('close',status=>resolve({status,stdout,stderr}));});
 assert.equal(res.status,0);
 assert.deepEqual(JSON.parse(res.stdout),[{id:'c',name:'자유'}]);
});

test('approval asksApproval catches indirect lists (지금 승인하실 것/결정 부탁/정해 주시면)', () => {
 const indirect = [
  '지금 승인하실 것 1. A 2. B',
  '승인하실 것 1. A 2. B',
  '승인할 것 정리해서 올림',
  '허락해 주실 것 1. A',
  '결정해 주세요: A vs B',
  '결정 부탁드립니다',
  '정해 주시면 진행하겠습니다',
  '정해 부탁합니다',
 ];
 for (const body of indirect) {
  assert.throws(() => validateApproval(body, '나이아-adk', {}, { humanDirected: true }), /업무-요청/);
  assert.throws(() => validateApproval(body, '업무-요청', {}, { humanDirected: true }), /양식 아님/);
  }
 // 사람 대상이 아니면(에이전트끼리) 새로 더한 꼴은 막지 않음
 assert.doesNotThrow(() => validateApproval('결정 부탁드립니다', '나이아-adk', {}));
 assert.throws(() => validateApproval('승인 부탁드립니다', '나이아-adk', {}), /업무-요청/);
 // 같은 꼴이 #업무-요청 양식이면 통과
 const form = '1. 제목: [배포] 조치\n2. 요약: 지금 승인하실 것 정리\n3. 문서: https://ax.nextain.io/d/03a4dd\n4. 승인 코드 (다음 글)';
 assert.doesNotThrow(() => validateApproval(form, '업무-요청', {}));
 // 한 글 꼴: 코드가 양식 안에 있으면 경고 없이 통과, 옛 "(다음 글)" 꼴은 통과하되 경고 문구를 돌려줌
 const oneForm = form.replace('4. 승인 코드 (다음 글)', '4. 승인 코드: MAIL-AB12CD');
 assert.equal(validateApproval(oneForm, '업무-요청', {}, { humanDirected: true }), undefined);
 assert.equal(validateApproval(form.replace('4. 승인 코드 (다음 글)', '4. 승인 코드: `MAIL-AB12CD`'), '업무-요청', {}, { humanDirected: true }), undefined);
 assert.equal(validateApproval(form.replace('4. 승인 코드 (다음 글)', '4. 승인 코드\nPLAN-ABC123 STEP-DEF456'), '업무-요청', {}, { humanDirected: true }), undefined);
 assert.equal(validateApproval(form, '업무-요청', {}, { humanDirected: true }), APPROVAL_OLD_FORM_WARNING);
 // 공백 없는 "승인코드" 도 양식으로 인정(서버·대시보드 정규식과 같음)
 assert.equal(validateApproval(form.replace('4. 승인 코드 (다음 글)', '4. 승인코드: MAIL-AB12CD'), '업무-요청', {}, { humanDirected: true }), undefined);
 // 양식이 아니면 오류 안내가 한 글 꼴을 보여 줌
 assert.throws(() => validateApproval('승인 부탁합니다', '업무-요청', {}), /4\. 승인 코드: <코드>/);
 // 통과해야 하는 알림 꼴은 그대로 통과
 assert.doesNotThrow(() => validateApproval('승인 코드 (다음 글)\n승인 코드 ABCD-1234', '나이아-adk'));
 assert.doesNotThrow(() => validateApproval('올렸습니다(글 번호 m123)', '나이아-adk'));
});

test('local path token and human-mention detectors', () => {
 for (const hit of ['결과 /home/x/RESULT.md 확인', '~/RESULT.md', '/tmp/a.txt', '/opt/ax/x', '/var/log/x']) {
  assert.equal(hasLocalPathToken(hit), true, hit);
 }
 for (const miss of ['결과 https://ax.nextain.io/d/03a4dd', '경로 /home', 'C:\\home\\x', '표 | A |']) {
  assert.equal(hasLocalPathToken(miss), false, miss);
 }
 assert.deepEqual(bodyMentionIds('@홍길동 확인 @Coder. 바람'), ['홍길동', 'coder']);
 assert.deepEqual(bodyMentionIds('멘션 없음'), []);
});

test('local path posts: human reply blocked, agent reply/short link/lookup failure pass', async t => {
 const parentHuman = { id: 'p-human', channel_id: 'c1', author_id: 'minho', author_kind: 'human', body: '검토 요청' };
 const parentAgent = { id: 'p-agent', channel_id: 'c1', author_id: 'coder', author_kind: 'agent', body: '작업 완료' };
 let postHits = 0;
 const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname.replace('/api/portal/messenger', '');
  res.setHeader('Content-Type', 'application/json');
  if (path === '/channels/c1/members') return res.end(JSON.stringify({ members: [{ memberId: '홍길동', memberKind: 'human' }, { memberId: '지나', memberKind: 'agent' }, { memberId: 'coder', memberKind: 'agent' }] }));
  if (path === '/channels') return res.end(JSON.stringify([{ id: 'c1', name: '나이아-adk' }, { id: 'c2', name: '업무-요청' }]));
  if (path === '/messages') {
   const only = url.searchParams.get('channel_id') === 'c1' ? [parentHuman, parentAgent] : [];
   return res.end(JSON.stringify({ messages: only }));
  }
  if (path === '/channels/c1/messages' || path === '/channels/c2/messages') {
   let body = '';
   for await (const chunk of req) body += chunk;
   postHits++;
   return res.end(JSON.stringify({ id: 'new', ...JSON.parse(body) }));
  }
  res.statusCode = 404;
  res.end('{}');
 });
 await new Promise((r) => server.listen(0, '127.0.0.1', r));
 t.after(() => server.close());
 const client = createClient({ url: `http://127.0.0.1:${server.address().port}`, token: 'test-only', env: {} });
 const dir = temporary();
 const write = (name, body) => { const file = join(dir, name); writeFileSync(file, body); return file; };
 // (a) "지금 승인하실 것" 목록이 사람 글 답글이면 막힘
 await assert.rejects(() => client.post('나이아-adk', 'p-human', write('a.md', '지금 승인하실 것 1. A 2. B')), /업무-요청/);
 // (b) 같은 글이 #업무-요청 양식이면 통과
 const form = '1. 제목: [배포] 조치\n2. 요약: 지금 승인하실 것 정리\n3. 문서: https://ax.nextain.io/d/03a4dd\n4. 승인 코드 (다음 글)';
 // 옛 꼴 경고는 전송 성공 뒤에만 stderr 로 나감
 const errs = []; const origErr = console.error; console.error = (...args) => errs.push(args.join(' '));
 try { await client.post('업무-요청', '-', write('b.md', form)); } finally { console.error = origErr; }
 assert.deepEqual(errs, [APPROVAL_OLD_FORM_WARNING]);
 // (c) 사람 글에 단 답글이 /home/ 경로면 막힘(정확한 문구)
 const blocked = await client.post('나이아-adk', 'p-human', write('c.md', '결과 정리했습니다. 파일: /home/x/RESULT.md')).then(() => null, (error) => error);
 assert.ok(blocked instanceof Error);
 assert.equal(blocked.message, LOCAL_PATH_GUIDE);
 // (d) 에이전트 글에 단 답글은 통과
 await client.post('나이아-adk', 'p-agent', write('d.md', '결과 정리했습니다. 파일: /home/x/RESULT.md'));
 // (e) 짧은 주소만 있으면 통과(사람 글 답글이라도)
 await client.post('나이아-adk', 'p-human', write('e.md', 'https://ax.nextain.io/d/03a4dd'));
 // (f) 답글 대상 조회 실패면 통과
 const flaky = createClient({ url: `http://127.0.0.1:${server.address().port}`, token: 'test-only', env: {}, fetchImpl: (url, options) => (String(url).includes('/messages?') ? Promise.reject(new Error('lookup boom')) : fetch(url, options)) });
 await flaky.post('나이아-adk', 'p-human', write('f.md', '결과 정리했습니다. 파일: /home/x/RESULT.md'));
 // 사람 멘션이 있으면 새 글이라도 막힘
 await assert.rejects(() => client.post('나이아-adk', '-', write('g.md', '@홍길동 확인 바람: /home/x/RESULT.md')), (error) => error.message === LOCAL_PATH_GUIDE);
 // (g) 에이전트 글에 단 답글의 "결정해 주세요"는 통과
 await client.post('나이아-adk', 'p-agent', write('h.md', '알파님 결정해 주세요: A vs B'));
 // (h) 사람 글에 단 답글의 "결정해 주세요"는 막힘
 await assert.rejects(() => client.post('나이아-adk', 'p-human', write('i.md', '결정해 주세요: A vs B')), /업무-요청/);
 // (i) 에이전트 멘션(답글 없음)은 경로가 있어도 통과
 await client.post('나이아-adk', '-', write('j.md', '@지나 /home/x/a.md 보세요'));
 // (j) @전체 는 사람 대상으로 막힘
 await assert.rejects(() => client.post('나이아-adk', '-', write('k.md', '@전체 /home/x/a.md')), (error) => error.message === LOCAL_PATH_GUIDE);
 // (k) 사람 대상 글의 UTC 시각은 막힘, 에이전트 대상은 통과
 await assert.rejects(() => client.post('나이아-adk', 'p-human', write('l.md', '배포는 07:15Z 에 끝났습니다')), (error) => error.message === UTC_TIME_GUIDE);
 await client.post('나이아-adk', 'p-agent', write('m.md', '배포는 07:15Z 에 끝났습니다'));
 await client.post('나이아-adk', 'p-human', write('n.md', '배포는 2025-01-01 16:15 KST 에 끝났습니다'));
 // (l) @사람 멘션 경로와 #업무-요청 경로에서도 UTC 시각은 막힘
 await assert.rejects(() => client.post('나이아-adk', '-', write('o.md', '@홍길동 작업 창은 06:00-07:15Z 입니다')), (error) => error.message === UTC_TIME_GUIDE);
 await assert.rejects(() => client.post('업무-요청', '-', write('p.md', '1. 제목: [배포] 조치\n2. 요약: UTC 07:15 에 끝남\n3. 문서: https://ax.nextain.io/d/03a4dd\n4. 승인 코드 (다음 글)')), (error) => error.message === UTC_TIME_GUIDE);
 assert.equal(postHits, 8);
});

test('future KST stamp posts: human reply blocked, agent reply passes', async t => {
 const parentHuman = { id: 'p-human', channel_id: 'c1', author_id: 'minho', author_kind: 'human', body: '검토 요청' };
 const parentAgent = { id: 'p-agent', channel_id: 'c1', author_id: 'coder', author_kind: 'agent', body: '작업 완료' };
 let postHits = 0;
 const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname.replace('/api/portal/messenger', '');
  res.setHeader('Content-Type', 'application/json');
  if (path === '/channels/c1/members') return res.end(JSON.stringify({ members: [{ memberId: '홍길동', memberKind: 'human' }, { memberId: '지나', memberKind: 'agent' }] }));
  if (path === '/channels') return res.end(JSON.stringify([{ id: 'c1', name: '나이아-adk' }]));
  if (path === '/messages') return res.end(JSON.stringify({ messages: [parentHuman, parentAgent] }));
  if (path === '/channels/c1/messages') {
   let body = '';
   for await (const chunk of req) body += chunk;
   postHits++;
   return res.end(JSON.stringify({ id: 'new', ...JSON.parse(body) }));
  }
  res.statusCode = 404;
  res.end('{}');
 });
 await new Promise((r) => server.listen(0, '127.0.0.1', r));
 t.after(() => server.close());
 const client = createClient({ url: `http://127.0.0.1:${server.address().port}`, token: 'test-only', env: {} });
 const dir = temporary();
 const write = (name, body) => { const file = join(dir, name); writeFileSync(file, body); return file; };
 // 2099년 날짜라 실제 지금보다 항상 늦다. 표지가 없어 사람 대상이면 막힌다.
 const future = '완료 시각 2099-12-31 23:59 KST';
 await assert.rejects(() => client.post('나이아-adk', 'p-human', write('kst-human.md', future)), (error) => error.message === KST_FUTURE_STAMP_GUIDE);
 await client.post('나이아-adk', 'p-agent', write('kst-agent.md', future));
 await assert.rejects(() => client.post('나이아-adk', '-', write('kst-mention.md', `@홍길동 ${future}`)), (error) => error.message === KST_FUTURE_STAMP_GUIDE);
 await client.post('나이아-adk', '-', write('kst-agent-mention.md', `@지나 ${future}`));
 // 표지가 있으면 사람 대상이라도 통과한다.
 await client.post('나이아-adk', 'p-human', write('kst-planned.md', '완료 시각 2099-12-31 23:59 KST 예정'));
 assert.equal(postHits, 3);
});

test('CLI humans / read --humans / messages pass filter query params and reject invalid flag combos', async t => {
 const seen=[];
 const server=createServer((req,res)=>{
  seen.push(req.url);
  res.setHeader('Content-Type','application/json');
  if (req.url.endsWith('/channels')) return res.end(JSON.stringify([{id:'ch-1',name:'ax사업'}]));
  res.end(JSON.stringify({messages:[{id:'m1',channel_id:'ch-1',author_id:'luke.yang',author_kind:'human',body:'@지나 확인'}]}));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
 const invoke=args=>new Promise(resolve=>{const child=spawn(process.execPath,[fileURLToPath(new URL('./msg.mjs',import.meta.url)),...args],{env:{PATH:process.env.PATH,NAIA_MESSENGER_URL:`http://127.0.0.1:${server.address().port}`,NAIA_MESSENGER_TOKEN:'test-only'}});let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);child.on('close',code=>resolve({code,stdout,stderr}));});

 const r1=await invoke(['humans','--author','luke.yang','--mentions','지나','--limit','20']);
 assert.equal(r1.code,0);
 assert.equal(JSON.parse(r1.stdout)[0].id,'m1');
 assert.match(seen.at(-1), /\/api\/portal\/messenger\/messages\?author_kind=human&author_id=luke\.yang&mentions=%EC%A7%80%EB%82%98&limit=20$/);

 const r2=await invoke(['read','ax사업','--humans','--author','luke.yang']);
 assert.equal(r2.code,0);
 assert.match(seen.at(-1), /\/api\/portal\/messenger\/channels\/ch-1\/messages\?limit=50&author_kind=human&author_id=luke\.yang$/);

 const r3=await invoke(['humans','--channel','ax사업','--since','m0']);
 assert.equal(r3.code,0);
 assert.match(seen.at(-1), /\/api\/portal\/messenger\/messages\?channel_id=ch-1&author_kind=human&since=m0$/);

 const r4=await invoke(['read','ax사업','--since','m0','--limit','1','--humans']);
 assert.equal(r4.code,0);
 assert.match(seen.at(-1), /\/api\/portal\/messenger\/channels\/ch-1\/messages\?limit=1&author_kind=human&since=m0$/);

 assert.equal((await invoke(['channels','--humans'])).code,1);
 assert.equal((await invoke(['messages','--humans','--author-kind','agent'])).code,1);
 assert.equal((await invoke(['humans','--author-kind','agent'])).code,1);
 assert.equal((await invoke(['humans','--limit','999'])).code,1);
});

test('client.withdraw passes id/code through to messenger approvals endpoint and sends reason', async t => {
 const seen=[];
 const server=createServer(async(req,res)=>{
  let body=''; for await (const chunk of req) body+=chunk;
  seen.push({url:req.url,token:req.headers['x-ax-agent-token'],body:body?JSON.parse(body):null});
  res.setHeader('Content-Type','application/json'); res.end(JSON.stringify({ok:true}));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
 const client=createClient({url:`http://127.0.0.1:${server.address().port}`,token:'test-only',env:{}});
 const ulid='01M9XZ16JQN13858FG8D1GC2AQ';
 await client.withdraw(ulid);
 await client.withdraw(`approval:${ulid}`);
 await client.withdraw('MAIL-AB12CD',{reason:'방향 변경'});
 await client.withdraw('channel-approval:MAIL-AB12CD');
 await assert.rejects(()=>client.withdraw('   '),/회수할/);
 assert.deepEqual(seen.map(s=>s.url),[
  `/api/portal/messenger/approvals/${encodeURIComponent(ulid)}/withdraw`,
  `/api/portal/messenger/approvals/${encodeURIComponent(`approval:${ulid}`)}/withdraw`,
  `/api/portal/messenger/approvals/${encodeURIComponent('MAIL-AB12CD')}/withdraw`,
  `/api/portal/messenger/approvals/${encodeURIComponent('channel-approval:MAIL-AB12CD')}/withdraw`,
 ]);
 assert.deepEqual(seen.map(s=>s.body),[{},{},{reason:'방향 변경'},{}]);
 assert.ok(seen.every(s=>s.token==='test-only'));
});

test('CLI withdraw passes id/code through, keeps --reason, and rejects bad arity', async t => {
 const seen=[];
 const server=createServer(async(req,res)=>{
  let body=''; for await (const chunk of req) body+=chunk;
  seen.push({url:req.url,body:body?JSON.parse(body):null});
  res.setHeader('Content-Type','application/json'); res.end(JSON.stringify({ok:true,item:{status:'withdrawn'}}));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
 const invoke=args=>new Promise(resolve=>{const child=spawn(process.execPath,[fileURLToPath(new URL('./msg.mjs',import.meta.url)),...args],{env:{PATH:process.env.PATH,NAIA_MESSENGER_URL:`http://127.0.0.1:${server.address().port}`,NAIA_MESSENGER_TOKEN:'test-only'}});let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);child.on('close',code=>resolve({code,stdout,stderr}));});
 const ulid='01M9XZ16JQN13858FG8D1GC2AQ';
 const r1=await invoke(['withdraw',ulid,'--reason','방향 변경']);
 assert.equal(r1.code,0,r1.stderr);
 assert.equal(JSON.parse(r1.stdout).item.status,'withdrawn');
 assert.equal(seen.at(-1).url,`/api/portal/messenger/approvals/${encodeURIComponent(ulid)}/withdraw`);
 assert.deepEqual(seen.at(-1).body,{reason:'방향 변경'});
 const r2=await invoke(['withdraw','MAIL-AB12CD']);
 assert.equal(r2.code,0,r2.stderr);
 assert.equal(seen.at(-1).url,`/api/portal/messenger/approvals/${encodeURIComponent('MAIL-AB12CD')}/withdraw`);
 assert.deepEqual(seen.at(-1).body,{});
 assert.equal((await invoke(['withdraw'])).code,1);
 const bad=await invoke(['withdraw',ulid,'--supersede','other']);
 assert.equal(bad.code,1);assert.match(bad.stderr,/msg\.mjs/);
 assert.equal((await invoke(['withdraw',ulid,'--since','m0'])).code,1);
 assert.equal((await invoke(['post','자유','-','어딘가','--reason','x'])).code,1);
});

test('CLI post --supersede sends supersede_message_ids, deduped and trimmed', async t => {
 let posted;
 const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  const path=url.pathname.replace('/api/portal/messenger','');
  res.setHeader('Content-Type','application/json');
  if(path==='/channels') return res.end(JSON.stringify([{id:'c',name:'자유'}]));
  if(path==='/channels/c/messages'&&req.method==='POST') {let body='';for await (const chunk of req) body+=chunk;posted=JSON.parse(body);return res.end(JSON.stringify({id:'new',...posted}));}
  res.statusCode=404;res.end('{}');
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
 const client=createClient({url:`http://127.0.0.1:${server.address().port}`,token:'test-only',env:{}});
 const dir=temporary(),file=join(dir,'body.md');writeFileSync(file,'| 표 | 허용 |');
 await client.post('자유','-',file,[],{supersedeIds:['id1','id2']});
 assert.deepEqual(posted.supersede_message_ids,['id1','id2']);
 await client.post('자유','-',file);
 assert.equal(posted.supersede_message_ids,undefined);
 const invoke=args=>new Promise(resolve=>{const child=spawn(process.execPath,[fileURLToPath(new URL('./msg.mjs',import.meta.url)),...args],{env:{PATH:process.env.PATH,NAIA_MESSENGER_URL:`http://127.0.0.1:${server.address().port}`,NAIA_MESSENGER_TOKEN:'test-only'}});let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);child.on('close',code=>resolve({code,stdout,stderr}));});
 const r=await invoke(['post','자유','-',file,'--supersede','id1, id2 ,id1']);
 assert.equal(r.code,0,r.stderr);
 assert.deepEqual(posted.supersede_message_ids,['id1','id2']);
});

test('CLI timeline passes query params, formats --pretty, and validates flags', async t => {
 const seen=[];
 const server=createServer((req,res)=>{
  seen.push(req.url);
  res.setHeader('Content-Type','application/json');
  if (req.url.endsWith('/channels')) return res.end(JSON.stringify([{id:'ch-1',name:'ax사업'}]));
  res.end(JSON.stringify({
   messages:[
    {id:'m2',channel_id:'ch-1',channel_name:'ax사업',author_id:'luke.yang',author_kind:'human',body:'두번째 메시지',created_at:1734220800000,reply_to_id:null,thread_root_id:null,explicit_thread_reply_count:0},
   ],
   next_before:1734220700000,
   next_cursor:'1734220700000:01JABCDEFGHJKMNPQRSTVWXYZ0',
   order:'desc',
   has_more:true,
  }));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
 const invoke=args=>new Promise(resolve=>{const child=spawn(process.execPath,[fileURLToPath(new URL('./msg.mjs',import.meta.url)),...args],{env:{PATH:process.env.PATH,NAIA_MESSENGER_URL:`http://127.0.0.1:${server.address().port}`,NAIA_MESSENGER_TOKEN:'test-only'}});let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);child.on('close',code=>resolve({code,stdout,stderr}));});

 const sinceIso='2026-12-15T00:00:00Z';
 const sinceMs=Date.parse(sinceIso);
 const r1=await invoke(['timeline','--limit','25','--since',sinceIso,'--before','1797379200000','--human-only','--order','asc']);
 assert.equal(r1.code,0,r1.stderr);
 const body1=JSON.parse(r1.stdout);
 assert.equal(body1.messages[0].id,'m2');
 assert.equal(body1.next_before,1734220700000);
 assert.equal(body1.next_cursor,'1734220700000:01JABCDEFGHJKMNPQRSTVWXYZ0');
 assert.match(seen.at(-1), new RegExp(`/api/portal/messenger/timeline\\?author_kind=human&since=${sinceMs}&before=1797379200000&limit=25&order=asc$`));

 const rCursor=await invoke(['timeline','--cursor','1734220700000:01JABCDEFGHJKMNPQRSTVWXYZ0','--limit','10']);
 assert.equal(rCursor.code,0,rCursor.stderr);
 assert.match(seen.at(-1), /\/api\/portal\/messenger\/timeline\?cursor=1734220700000%3A01JABCDEFGHJKMNPQRSTVWXYZ0&limit=10$/);

 const rBeforeComp=await invoke(['timeline','--before','1734220700000:01JABCDEFGHJKMNPQRSTVWXYZ0','--limit','10']);
 assert.equal(rBeforeComp.code,0,rBeforeComp.stderr);
 assert.match(seen.at(-1), /\/api\/portal\/messenger\/timeline\?before=1734220700000%3A01JABCDEFGHJKMNPQRSTVWXYZ0&limit=10$/);

 const r2=await invoke(['timeline','--limit','200','--pretty']);
 assert.equal(r2.code,0,r2.stderr);
 assert.match(r2.stdout, /#ax사업 @luke\.yang \(human\): 두번째 메시지/);
 assert.match(r2.stdout, /next_before=1734220700000/);
 assert.match(r2.stdout, /next_cursor=1734220700000:01JABCDEFGHJKMNPQRSTVWXYZ0/);

 assert.equal((await invoke(['timeline','--limit','201'])).code,1);
 assert.equal((await invoke(['timeline','--order','invalid'])).code,1);
 assert.equal((await invoke(['timeline','--since','not-a-timestamp'])).code,1);
 assert.equal((await invoke(['timeline','--cursor','not-a-cursor'])).code,1);
 assert.equal((await invoke(['timeline','--cursor','1734220700000'])).code,1);
 assert.equal((await invoke(['messages','--pretty'])).code,1);
 assert.equal((await invoke(['messages','--order','asc'])).code,1);
 assert.equal((await invoke(['messages','--cursor','1734220700000:abc'])).code,1);
});
