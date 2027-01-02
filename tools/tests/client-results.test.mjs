#!/usr/bin/env node
// HTTP regression tests for card replies, oversized context and repeat guards.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '../..');
const SRC = process.env.SERVER_MJS || path.join(REPO, 'server.mjs');

const frame = (t, fin = '') => `data:${JSON.stringify({ success: true, code: 0, data: { flowResult: { outContent: t, reasoningContent: '', finishReason: fin, modelType: 'huoshan_deepseek_v4_1_flash' } } })}\n\n`;

// 模型原话：故意带能力断言，容易被错误拼接
let received=''; let MODEL_ANSWER='收到，按提供的颜色继续。';
let rejectNext=false;const lengths=[];

function startMock() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (!req.url.includes('/chat/v2/add')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ success: true, data: { modelList: [{ modelType: 'huoshan_deepseek_v4_1_flash', description: 'DS', defaultMode: 1 }] } }));
      }
      // 真上游是累积式全文，这里同形态发两帧
      received=body;
      lengths.push(JSON.parse(body).dialogueInput.dialogue.length);
      if(rejectNext){
        rejectNext=false;
        res.writeHead(200,{'content-type':'application/json'});
        return res.end(JSON.stringify({success:false,message:'文本输入内容已超最大字符限制'}));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(frame("").replace('"reasoningContent":""','"reasoningContent":"abc"'));
      setTimeout(() => { res.write(frame(MODEL_ANSWER, 'stop')); res.end(); }, 5);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function freePort() {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function readStream(base, payload) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const ct = res.headers.get('content-type') || '';
  const raw = await res.text();
  if (ct.includes('application/json')) {
    try {
      const j = JSON.parse(raw);
      return { text: j.choices?.[0]?.message?.content || '', finish: j.choices?.[0]?.finish_reason || null, raw };
    } catch {}
  }
  let text = '';
  let finish = null;
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const p = line.slice(5).trim();
    if (!p || p === '[DONE]') continue;
    try {
      const j = JSON.parse(p);
      const c = j.choices?.[0];
      if (c) { text += c.delta?.content || ''; if (c.finish_reason) finish = c.finish_reason; }
    } catch {}
  }
  return { text, finish, raw };
}

const WEB_SEARCH = [{ type: 'function', function: { name: 'web_search', description: 'search', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }];

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcloud-results-'));
  fs.copyFileSync(SRC, path.join(tmp, 'server.mjs'));
  const label = path.join(REPO, 'app-label.mjs');
  if (fs.existsSync(label)) fs.copyFileSync(label, path.join(tmp, 'app-label.mjs'));

  const mock = await startMock();
  const port = await freePort();
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({
    authorization: 'Basic dGVzdDp0ZXN0', account: '00000000000', userId: '1',
    host: '127.0.0.1', port, baseUrl: `http://127.0.0.1:${mock.address().port}`,
    model: 'deepseek-v4.1-flash', sessionId: '', apiKey: '',
  }, null, 1));

  const child = spawn(process.execPath, ['server.mjs'], { cwd: tmp, env: { ...process.env, SESSION_BIND: '1', SESSION_DELTA: '0',SESSION_KEY_MODE:'conv' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));

  const base = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { up = (await fetch(`${base}/health`)).ok; } catch {}
      if (!up) await new Promise((r) => setTimeout(r, 100));
    }
    if (!up) throw new Error('代理没起来：\n' + log.slice(-600));

    const ask='ask_user_question', q='请选择颜色', answer='天青色723';
    const tools=[{type:'function',function:{name:ask,parameters:{type:'object',properties:{}}}}];
    const items=[{role:'user',content:'帮我选择海报配色'},{role:'assistant',content:null,tool_calls:[{id:'card1',type:'function',function:{name:ask,arguments:JSON.stringify({questions:[{question:q}]})}}]}];
    const tool={role:'tool',tool_call_id:'card1',content:answer};
    for(const [label,result,more,expected] of [
      ['text',tool,[],true],
      ['structured',{...tool,content:{answers:{color:answer}}},[],true],
      ['parts',{...tool,content:[{type:'output_text',text:answer}]},[],true],
      ['compressed',tool,Array.from({length:4},(_,i)=>({...tool,tool_call_id:'other'+i,content:'x'.repeat(12000)})),true],
      ['new turn',tool,[{role:'user',content:'请给我介绍春天'}],false],
      ['other tool',{...tool,tool_call_id:'other',name:'read'},[],false],
      ['cancelled',{...tool,content:'{"cancelled":true}'},[],false],
      ['empty',{...tool,content:''},[],false]]){
      received='';
      await readStream(base,{stream:true,tools,messages:[...items,result,...more]});
      const marker='[当前任务的提问卡片回复]';
      const suffix=received.split(marker)[1]||'';
      const pass=received.length>0 && (expected ? suffix.includes(answer)&&suffix.includes(q):!suffix);
      console.log(label,pass,'length',received.length);if(!pass)process.exitCode=1;
    }
    const marker='[当前任务的提问卡片回复]';
    const trailer='\n\nFile sandbox enforcement is partial on this host.';
    for (const [label,code,answers,expected] of [
      ['mixed','await tools.ask_user_question({questions:qs})',[{id:'x',selected:['秋季']},{id:'y',selected:['梨','西瓜']},{id:'z',custom:answer}],['秋季','梨','西瓜',answer]],
      ['skip','await tools.ask_user_question({})',[{id:'x',selected:[],custom:''}],[]],
      ['unrelated','await tools.read({})',[{id:'x',custom:answer}],[]],
      ['partial','await tools.ask_user_question({})',[{id:'x',skipped:true,custom:'旧内容'},{id:'y',custom:answer}],[answer]]
    ]) {
      const fn={name:'run_code',arguments:JSON.stringify({code})};
      const messages=[items[0],{role:'assistant',tool_calls:[{id:'card1',type:'function',function:fn}]},{...tool,content:JSON.stringify({answers})+trailer}];
      received='';
      await readStream(base,{stream:true,tools:[{...tools[0],function:{...tools[0].function,name:'run_code'}}],messages});
      const suffix=received.split(marker)[1]||'';
      const pass=!!received && (expected.length ? expected.every(v=>suffix.includes(v)) && !/旧内容|File sandbox/.test(suffix) : !suffix);
      console.log(label,pass);if(!pass)process.exitCode=1;
    }
    const rc=[{type:'function',function:{name:'run_code',parameters:{type:'object'}}}];
    const history=[{role:'system',content:'长'.repeat(45000)},items[0]];
    function pair(code,result){
      const id='call'+history.length;
      history.push({role:'assistant',tool_calls:[{id,type:'function',function:{name:'run_code',arguments:JSON.stringify({code,description:id})}}]},{role:'tool',tool_call_id:id,content:result});
    }
    pair('await tools.apply_patch({})','Success: updated demo-7842');
    pair('await tools.read({})','x'.repeat(50000));
    pair('await tools.read({})','');
    pair('await tools.read({})','Error: limit must be less than or equal to 2000');
    await readStream(base,{stream:true,tools:rc,messages:history});
    for(const v of ['updated demo-7842','无有效输出','limit must be less than or equal to 2000']){
      if(!received.includes(v))throw Error(v);
    }
    console.log('long context OK');
    MODEL_ANSWER='<tool_call>'+JSON.stringify({name:'run_code',arguments:{code:'await tools.read({})',description:'retry'}})+'</tool_call>';
    for(const stream of [true,false])for(const fresh of [false,true]){
      const r=await readStream(base,{stream,tools:rc,messages:fresh?[...history,{role:'user',content:'请再读一次'}]:history});
      console.log({stream,fresh,finish:r.finish});
      if(fresh?r.finish!=='tool_calls':!r.text.includes('已停止重复调用')){console.log(r.text.slice(0,250),log.slice(-450));process.exitCode=1}
    }
    history.length=1;
    history.push({role:'user',content:'开发一个完整游戏，创建 demo.html 并验证。代号灯塔891'});
    pair('await tools.write({path:"demo.html",content:"/*__UI__*/"})','{"operation":"create"}');
    const read=(offset,limit)=>'await tools.read({file_path:"demo.html",offset:'+offset+',limit:'+limit+'})';
    pair(read(1,2),'1: function showMap(){}\n2: const gold=100');
    pair(read(3,2),'3: const HP=50\n4: /*__UI__*/');
    history.push({role:'user',content:'<system-reminder>current time</system-reminder>'});
    const call=code=>'<tool_call>'+JSON.stringify({name:'run_code',arguments:{code}})+'</tool_call>';
    async function verify(label,answer,want,stream=true){
      MODEL_ANSWER=answer;
      const r=await readStream(base,{stream,tools:rc,messages:history});
      if(!want(r))throw Error(label+' '+r.finish+' '+r.text.slice(0,160));
      console.log(label,'OK');
    }
    await verify('merged ranges',call(read(2,2)),r=>r.finish==='stop'&&r.text.includes('停止重复检查'));
    if(!received.includes('灯塔891')||!received.includes('showMap'))throw Error('goal and interface');
    await verify('different section',call(read(5,3)),r=>r.finish==='tool_calls');
    for(const stream of [true,false]){
      await verify('unfinished '+stream,'已经完成开发。',r=>r.text.includes('尚未确认完成')&&!r.text.includes('已经完成开发'),stream);
    }
    pair('await tools.edit({path:"demo.html",new_string:"boot()"})','Success');
    await verify('verify after change',call(read(2,2)),r=>r.finish==='tool_calls');
    pair(read(2,2),'Error: invalid arguments');
    await verify('failed read',call(read(2,2)),r=>r.finish==='tool_calls');
    pair(read(1,2),'1: init()\n2: boot()');
    pair(read(3,2),'3: ready()\n4: run()');
    pair(read(5,2),'5: end()\n6: done()');
    await verify('verified completion','已经完成开发，回读确认入口存在。',r=>r.text.includes('回读确认入口存在'));
    history.push({role:'user',content:'停止任务，不再操作。'});
    await verify('stop','已停止。',r=>r.finish==='stop'&&r.text.includes('已停止'));
    const doc='请查找发货站名。'+'海面平静，晴。'.repeat(8200)+'临时发货站为青松湾83916。'+'晴，风平浪静。'.repeat(8200)+'请回答发货站名。';
    const askContext=(s,t)=>readStream(base,{model:'deepseek-v4.1-flash',tools:rc,stream:true,session_id:s,messages:[{role:'user',content:t}]});
    const check=(ok,label)=>{if(!ok)throw Error(label+' '+lengths.slice(-3));console.log(label,'OK')};
    MODEL_ANSWER='模拟回答';
    await askContext('alpha',doc);
    check(received.includes('青松湾83916') && lengths.at(-1)<=29500,'long input');
    await askContext('beta','此前发货站叫什么？');
    check(!received.includes('青松湾83916'),'isolated');
    await askContext('alpha','此前发货站叫什么？');
    check(received.includes('青松湾83916'),'recall');
    await askContext('alpha','清空上下文');
    await askContext('alpha','此前发货站叫什么？');
    check(!received.includes('青松湾83916'),'clear');
    const count=lengths.length;
    rejectNext=true;
    await askContext('gamma',doc);
    check(lengths.length===count+2 && lengths.at(-1)<lengths.at(-2) && received.includes('青松湾83916'),'smaller retry');
    const before=lengths.length;
    await askContext('large','文'.repeat(1000001));
    check(lengths.length===before,'local limit');
  } finally {child.kill();mock.close()}
}
await main();
