// 端到端工具调用任务：扮演 DSH 客户端，走代理完成一个真实的多轮任务。
// 目的：不是测单个接口，而是让模型连续 3~5 轮调用工具把事做完，
// 同时记录每轮的 tool_calls / 正文，暴露"拒绝调工具""编造内容""标记泄漏"。
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const PROXY = 'http://127.0.0.1:8787/v1/chat/completions';
const cfg = JSON.parse(readFileSync(process.argv[2] + '/config.json', 'utf8'));
const KEY = cfg.apiKey || '';
const MODEL = cfg.model || 'huoshan_deepseek_v4_1_flash';

// 工作目录：独立的沙箱，避免污染项目
const ROOT = path.join(process.env.TEMP, 'ts-tool-task');
mkdirSync(ROOT, { recursive: true });

const TOOLS = [
  { type: 'function', function: { name: 'write', description: '写入文本文件（覆盖）', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } } },
  { type: 'function', function: { name: 'read', description: '读取文本文件', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } } },
  { type: 'function', function: { name: 'bash', description: '执行 shell 命令', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
];

function run(name, args) {
  const a = args || {};
  try {
    if (name === 'write') {
      const p = String(a.file_path || '');
      if (!p) return 'ERROR: file_path missing';
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, String(a.content ?? ''), 'utf8');
      return `OK: wrote ${String(a.content ?? '').length} chars to ${p}`;
    }
    if (name === 'read') {
      const p = String(a.file_path || '');
      if (!existsSync(p)) return `ERROR: not found: ${p}`;
      const t = readFileSync(p, 'utf8');
      return t.length > 4000 ? t.slice(0, 4000) + '\n…(truncated)' : t;
    }
    if (name === 'bash') {
      const out = execFileSync('cmd.exe', ['/c', String(a.command || '')], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
      return String(out || '').trim() || '(no output)';
    }
  } catch (e) {
    return 'ERROR: ' + (e.message || String(e));
  }
  return 'ERROR: unknown tool ' + name;
}

const STREAM = process.env.STREAM === '1';

async function turn(messages) {
  const t0 = Date.now();
  const r = await fetch(PROXY, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model: MODEL, stream: STREAM, tools: TOOLS, messages }),
    signal: AbortSignal.timeout(180000),
  });

  if (!STREAM) {
    const j = await r.json();
    const msg = j.choices?.[0]?.message || {};
    return { status: r.status, finish: j.choices?.[0]?.finish_reason, msg, ms: Date.now() - t0, usage: j.usage };
  }

  // 流式：按 SSE 拼 tool_calls（index 聚合），并统计正文
  let content = '';
  let finish = null;
  const byIndex = new Map();
  let firstByte = 0;
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!firstByte) firstByte = Date.now() - t0;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const ln of lines) {
      const s = ln.trim();
      if (!s.startsWith('data:')) continue;
      const d = s.slice(5).trim();
      if (!d || d === '[DONE]') continue;
      let j; try { j = JSON.parse(d); } catch { continue; }
      const c = j.choices?.[0];
      if (!c) continue;
      if (c.delta?.content) content += c.delta.content;
      for (const t of c.delta?.tool_calls || []) {
        const idx = t.index ?? 0;
        const cur = byIndex.get(idx) || { id: '', name: '', arguments: '' };
        if (t.id) cur.id = t.id;
        if (t.function?.name) cur.name += t.function.name;
        if (t.function?.arguments) cur.arguments += t.function.arguments;
        byIndex.set(idx, cur);
      }
      if (c.finish_reason) finish = c.finish_reason;
    }
  }
  const calls = [...byIndex.values()]
    .filter((c) => c.name)
    .map((c) => ({ id: c.id || 'call_' + Math.random().toString(16).slice(2), type: 'function', function: { name: c.name, arguments: c.arguments } }));
  return { status: r.status, finish, msg: { content, tool_calls: calls }, ms: Date.now() - t0, firstByte };
}

const TASK = [
  `在目录 ${ROOT} 下完成三件事：`,
  '1) 用 write 创建文件 calc.js，内容是一个导出 add(a,b) 的函数，函数里对两个参数都做数字校验，非法时抛错；',
  '2) 用 bash 运行 node 执行它，验证 add(2,3) 等于 5、add("x",1) 抛错；',
  '3) 用 read 读回 calc.js 确认内容正确。',
  '要求：每完成一步再做下一步，全部完成后用一句话汇报结果。',
].join('\n');

const messages = [{ role: 'user', content: TASK }];
let callsTotal = 0;
let leaked = 0;

for (let round = 1; round <= 8; round++) {
  const r = await turn(messages);
  const calls = r.msg.tool_calls || [];
  const text = (r.msg.content || '').trim();
  const markup = /<tool_call|<\u200btool_call|<｜/.test(text);

  console.log(`\n--- 第 ${round} 轮  status=${r.status} finish=${r.finish} 耗时=${r.ms}ms${r.firstByte ? ' 首字节=' + r.firstByte + 'ms' : ''} calls=${calls.length} 正文=${text.length}字 ${markup ? '❌标记泄漏' : ''} ---`);
  if (text) console.log(`  正文: ${JSON.stringify(text.slice(0, 180))}`);
  if (markup) leaked++;

  if (!calls.length) {
    if (r.finish === 'stop') { console.log('\n=== 任务结束（无更多工具调用）==='); break; }
    console.log('\n=== 无调用且未 stop，中止 ===');
    break;
  }

  messages.push({ role: 'assistant', content: r.msg.content || '', tool_calls: calls });
  for (const c of calls) {
    callsTotal++;
    const name = c.function?.name;
    let args = {};
    try { args = JSON.parse(c.function?.arguments || '{}'); } catch { args = { __badJson: c.function?.arguments }; }
    const out = run(name, args);
    console.log(`  → ${name}(${JSON.stringify(args).slice(0, 100)})`);
    console.log(`    ← ${String(out).replace(/\s+/g, ' ').slice(0, 160)}`);
    messages.push({ role: 'tool', tool_call_id: c.id, name, content: String(out) });
  }
}

console.log(`\n===== 汇总：工具调用 ${callsTotal} 次，标记泄漏轮次 ${leaked} =====`);
