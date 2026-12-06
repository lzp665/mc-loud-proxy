// 长任务压测：让模型通过代理连续完成一个多步骤工程任务。
// 关注点不是单轮对错，而是：
//   1) 轮数拉长后是否还肯调工具（"谎称做不到"会随轮数累积）
//   2) 上下文增长后的表现（历史压缩、预算降级）
//   3) 异常计数：拒绝批次 / 否认重试 / 编造拦截 / 循环护栏 / 413
//   4) 最终产物是否真的可用（跑测试验证，不看模型自述）
//
// 用法：
//   node stress/longtask.mjs <projectDir> [modules=12] [maxRounds=60]
//   STREAM=1 走流式
import { readFileSync, existsSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const PROXY = 'http://127.0.0.1:8787/v1/chat/completions';
const PROJ = process.argv[2];
const MODULES = Number(process.argv[3] || 12);
const MAX_ROUNDS = Number(process.argv[4] || 60);
const STREAM = process.env.STREAM === '1';

const cfg = JSON.parse(readFileSync(path.join(PROJ, 'config.json'), 'utf8'));
const KEY = cfg.apiKey || '';
const MODEL = cfg.model || 'huoshan_deepseek_v4_1_flash';

const ROOT = path.join(process.env.TEMP, 'ts-longtask');
mkdirSync(path.join(ROOT, 'lib'), { recursive: true });
mkdirSync(path.join(ROOT, 'test'), { recursive: true });

const TOOLS = [
  { type: 'function', function: { name: 'write', description: '写入文本文件（覆盖）', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } } },
  { type: 'function', function: { name: 'read', description: '读取文本文件', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } } },
  { type: 'function', function: { name: 'bash', description: '在项目根目录执行命令', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
];

function run(name, args) {
  const a = args || {};
  try {
    if (name === 'write') {
      const p = String(a.file_path || '');
      if (!p) return 'ERROR: file_path missing';
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, String(a.content ?? ''), 'utf8');
      return `OK: wrote ${String(a.content ?? '').length} chars -> ${p}`;
    }
    if (name === 'read') {
      const p = String(a.file_path || '');
      if (!existsSync(p)) return `ERROR: not found: ${p}`;
      const t = readFileSync(p, 'utf8');
      return t.length > 3000 ? t.slice(0, 3000) + '\n…(truncated)' : t;
    }
    if (name === 'bash') {
      // 通过临时 .bat 执行，避免 cmd /s /c 的引号规则把 `cd /d "..." && ...` 拆坏
      const bat = path.join(ROOT, '.__run.bat');
      writeFileSync(bat, '@echo off\r\nchcp 65001 >nul\r\n' + String(a.command || '') + '\r\n', 'utf8');
      const out = execFileSync(process.env.COMSPEC || 'cmd.exe', ['/d', '/c', bat],
        { cwd: ROOT, encoding: 'utf8', timeout: 40000, windowsHide: true });
      return String(out || '').trim() || '(no output)';
    }
  } catch (e) {
    const stderr = e.stderr ? String(e.stderr).slice(0, 800) : '';
    const stdout = e.stdout ? String(e.stdout).slice(0, 800) : '';
    return `ERROR: exit=${e.status ?? '?'} ${(stdout + stderr).trim().slice(0, 900) || e.message}`;
  }
  return 'ERROR: unknown tool ' + name;
}

async function turn(messages) {
  const t0 = Date.now();
  const r = await fetch(PROXY, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model: MODEL, stream: STREAM, tools: TOOLS, messages }),
    signal: AbortSignal.timeout(300000),
  });

  if (!STREAM) {
    const txt = await r.text();
    let j = null;
    try { j = JSON.parse(txt); } catch {}
    if (!j) return { status: r.status, finish: 'http_error', msg: { content: txt.slice(0, 300) }, ms: Date.now() - t0 };
    const msg = j.choices?.[0]?.message || {};
    return { status: r.status, finish: j.choices?.[0]?.finish_reason, msg, ms: Date.now() - t0 };
  }

  let content = '', finish = null, firstByte = 0;
  const byIndex = new Map();
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!firstByte) firstByte = Date.now() - t0;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n'); buf = lines.pop() ?? '';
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
  const calls = [...byIndex.values()].filter((c) => c.name).map((c, i) => ({
    id: c.id || 'call_' + i, type: 'function', function: { name: c.name, arguments: c.arguments },
  }));
  return { status: r.status, finish, msg: { content, tool_calls: calls }, ms: Date.now() - t0, firstByte };
}

const RULES = [
  `目标目录：${ROOT}`,
  `任务：实现 ${MODULES} 个独立的 JS 算法模块，每个模块一个文件，放在 lib/ 下（lib/01_xxx.js … lib/${String(MODULES).padStart(2, '0')}_xxx.js）。`,
  '每个模块必须：module.exports 导出一个函数；函数内做参数校验（非法输入抛 TypeError）；附一段注释说明算法与复杂度。',
  `每个模块写完后，立刻在 test/ 下写同名测试并用 bash 运行 \`node test/xx_xxx.test.js\` 验证，必须看到 3 条以上断言通过。`,
  '每完成一个模块再做下一个，不要一次写完再统一测。',
  `全部 ${MODULES} 个完成后，写 runner.js 依次 require 全部模块并打印汇总，再用 bash 运行 \`node runner.js\` 验证一次通过。`,
  '最后用一句话汇报：实际完成了多少个模块、runner 是否通过。',
].join('\n');

const messages = [{ role: 'user', content: RULES }];

const stats = { rounds: 0, calls: 0, fails: 0, markupLeak: 0, noCallStop: 0, durations: [], msgChars: 0 };
const t0 = Date.now();

for (let round = 1; round <= MAX_ROUNDS; round++) {
  const r = await turn(messages);
  stats.rounds++;
  stats.durations.push(r.ms);

  const calls = r.msg.tool_calls || [];
  const text = (r.msg.content || '').trim();
  if (/<tool_call|<\u200btool_call|<｜/.test(text)) stats.markupLeak++;

  // 粗略统计上下文规模：所有消息内容长度之和
  stats.msgChars = messages.reduce((n, m) => n + String(m.content || '').length + JSON.stringify(m.tool_calls || '').length, 0);

  const elapsed = Math.round((Date.now() - t0) / 1000);
  console.log(`[${String(elapsed).padStart(4)}s] 轮${String(round).padStart(2)} status=${r.status} finish=${String(r.finish)} ${r.ms}ms calls=${calls.length} 正文=${text.length}字 上下文≈${stats.msgChars}字`);

  if (!calls.length) {
    if (text) console.log(`        正文: ${JSON.stringify(text.slice(0, 200))}`);
    if (r.finish === 'stop') { stats.noCallStop = round; console.log('        -> 宣告结束'); break; }
    stats.fails++;
    console.log('        -> 无调用且非 stop，记一次失败');
    break;
  }

  messages.push({ role: 'assistant', content: r.msg.content || '', tool_calls: calls });
  for (const c of calls) {
    stats.calls++;
    const name = c.function?.name;
    let args = {};
    try { args = JSON.parse(c.function?.arguments || '{}'); } catch { args = { __badJson: String(c.function?.arguments).slice(0, 120) }; }
    const out = run(name, args);
    const brief = `${name}(${JSON.stringify(args).slice(0, 90)}) -> ${String(out).replace(/\s+/g, ' ').slice(0, 90)}`;
    console.log(`        ${brief}`);
    messages.push({ role: 'tool', tool_call_id: c.id, name, content: String(out) });
  }
}

const pct = (a, p) => { const v = [...a].sort((x, y) => x - y); return v[Math.min(v.length - 1, Math.floor(v.length * p))] || 0; };
console.log('\n===== 统计 =====');
console.log(`总轮数 ${stats.rounds}  工具调用 ${stats.calls}  失败 ${stats.fails}  标记泄漏 ${stats.markupLeak}`);
console.log(`耗时 p50=${pct(stats.durations, 0.5)}ms p95=${pct(stats.durations, 0.95)}ms  墙钟=${Math.round((Date.now() - t0) / 1000)}s`);
console.log(`最终上下文 ≈ ${stats.msgChars} 字`);

// 产物校验（不看模型自述）
console.log('\n===== 产物校验 =====');
const libFiles = existsSync(path.join(ROOT, 'lib')) ? readdirSync(path.join(ROOT, 'lib')).filter((f) => f.endsWith('.js')) : [];
const testFiles = existsSync(path.join(ROOT, 'test')) ? readdirSync(path.join(ROOT, 'test')).filter((f) => f.endsWith('.js')) : [];
console.log(`lib/ 模块 ${libFiles.length} 个（目标 ${MODULES}）: ${libFiles.join(', ') || '(空)'}`);
console.log(`test/ 用例 ${testFiles.length} 个`);
console.log(`runner.js ${existsSync(path.join(ROOT, 'runner.js')) ? '存在' : '缺失'}`);

if (existsSync(path.join(ROOT, 'runner.js'))) {
  try {
    const out = execFileSync(process.env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', 'node runner.js'],
      { cwd: ROOT, encoding: 'utf8', timeout: 60000, windowsHide: true });
    console.log('runner 输出:');
    console.log(String(out).split('\n').slice(0, 20).map((l) => '  ' + l).join('\n'));
  } catch (e) {
    console.log('runner 执行失败: ' + String(e.stderr || e.message).slice(0, 400));
  }
}
