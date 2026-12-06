// 多维度矩阵压测：把代理的各个面都扫一遍，输出一张表。
// 每个用例独立、失败隔离；只统计"代理行为"，模型本身答得好不好不在评判范围。
import { readFileSync } from 'node:fs';

const PROJ = process.argv[2];
const cfg = JSON.parse(readFileSync(PROJ + '/config.json', 'utf8'));
const KEY = cfg.apiKey || '';
const BASE = 'http://127.0.0.1:8787';
const URL = BASE + '/v1/chat/completions';

const results = [];
function rec(dim, name, ok, detail) {
  results.push({ dim, name, ok, detail });
  console.log(`${ok === null ? '·' : ok ? '✅' : '❌'} [${dim}] ${name} :: ${detail}`);
}

async function post(body, { stream = false, timeout = 180000, signal } = {}) {
  const t0 = Date.now();
  const r = await fetch(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ stream, ...body }),
    signal: signal || AbortSignal.timeout(timeout),
  });
  const ms = Date.now() - t0;
  if (!stream) {
    const txt = await r.text();
    let j = null; try { j = JSON.parse(txt); } catch {}
    return { status: r.status, ms, json: j, text: txt };
  }
  let content = '', reasoning = '', frames = 0, first = 0, finish = null, toolFrames = 0;
  for (const ln of (await r.text()).split('\n')) {
    const t = ln.trim();
    if (!t.startsWith('data:')) continue;
    const d = t.slice(5).trim();
    if (!d || d === '[DONE]') continue;
    let j; try { j = JSON.parse(d); } catch { continue; }
    const c = j.choices?.[0];
    if (!c) continue;
    frames++;
    if (!first) first = ms;
    if (c.delta?.content) content += c.delta.content;
    if (c.delta?.reasoning_content) reasoning += c.delta.reasoning_content;
    if (c.delta?.tool_calls) toolFrames++;
    if (c.finish_reason) finish = c.finish_reason;
  }
  return { status: r.status, ms, content, reasoning, frames, toolFrames, finish };
}

const LEAK = /<tool_call|<\u200btool_call|<call>|<ds_safety|<｜|<\/tool_call/i;

// ── A 并发 ─────────────────────────────────────────────
async function dimConcurrency(n) {
  const one = () => post({ model: cfg.model, messages: [{ role: 'user', content: '只回一个字：好' }] });
  const t0 = Date.now();
  const all = await Promise.allSettled(Array.from({ length: n }, one));
  const okN = all.filter((x) => x.status === 'fulfilled' && x.value.status === 200).length;
  const wall = Date.now() - t0;
  const ms = all.filter((x) => x.status === 'fulfilled').map((x) => x.value.ms);
  rec('并发', `${n} 路同时`, okN === n, `${okN}/${n} 成功，墙钟 ${wall}ms，最慢 ${Math.max(...ms)}ms`);
}

// ── B 长上下文边界 ─────────────────────────────────────
async function dimLongInput() {
  for (const n of [20000, 28000, 29500, 32000]) {
    const big = '这是一段用于占位的说明文字。'.repeat(Math.ceil(n / 13)).slice(0, n);
    try {
      const r = await post({ model: cfg.model, messages: [{ role: 'user', content: big + '\n\n只回两个字：收到' }] });
      const ok = r.status === 200 || (r.status === 413 && n > 29500);
      rec('长上下文', `${n} 字`, ok, `status=${r.status} ${r.ms}ms ${r.json?.error?.code || ''}`);
    } catch (e) {
      rec('长上下文', `${n} 字`, false, 'ERR ' + e.message);
    }
  }
}

// ── C 多模型 ───────────────────────────────────────────
async function dimModels() {
  const models = ['deepseek-v4.1-flash', 'huoshan_deepseek_v4_1_flash', 'huoshan_glm_5_3', 'blian_deepseek_v4_pro', 'qwen3.8-max'];
  for (const m of models) {
    try {
      const r = await post({ model: m, messages: [{ role: 'user', content: '只回两个字：收到' }] }, { stream: true });
      const ok = r.status === 200 && r.content.length > 0 && !LEAK.test(r.content);
      rec('多模型', m, ok, `status=${r.status} ${r.ms}ms 帧=${r.frames} 正文=${r.content.length}字`);
    } catch (e) {
      rec('多模型', m, false, 'ERR ' + e.message);
    }
  }
}

// ── D 工具调用形态 ─────────────────────────────────────
async function dimTools() {
  const tools = [
    { type: 'function', function: { name: 'write', description: '写文件', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } } },
    { type: 'function', function: { name: 'bash', description: '执行命令', parameters: { type: 'object', properties: { description: { type: 'string' }, command: { type: 'string' } }, required: ['description', 'command'] } } },
  ];
  // D1 大参数（约 40KB 内容）
  {
    const bigCode = 'function f(a){return a+1;}\n'.repeat(1600);
    const r = await post({ model: cfg.model, tools, messages: [{ role: 'user', content: `把这段代码原样写到 big.js：\n${bigCode}` }] }, { stream: true });
    const ok = r.status === 200 && r.toolFrames > 0 && !LEAK.test(r.content);
    rec('工具', '40KB 参数', ok, `status=${r.status} 帧=${r.frames} 工具帧=${r.toolFrames} 正文=${r.content.length}字`);
  }
  // D2 多工具一轮
  {
    const r = await post({ model: cfg.model, tools, messages: [{ role: 'user', content: '分别用 write 写 a.txt 内容 1，用 bash 输出当前目录，两个都要做。' }] }, { stream: true });
    const ok = r.status === 200 && r.toolFrames > 0 && !LEAK.test(r.content);
    rec('工具', '一轮多调用', ok, `status=${r.status} 工具帧=${r.toolFrames} 正文=${r.content.length}字`);
  }
  // D3 显式要求调用但内容含引号/反斜杠（JSON 转义压力）
  {
    const tricky = '路径 C:\\Windows\\win.ini，含"双引号"和\\反斜杠，还有换行';
    const r = await post({ model: cfg.model, tools, messages: [{ role: 'user', content: `把上面这段原文写进 t.txt。原文：${tricky}` }] }, { stream: true });
    const ok = r.status === 200 && !LEAK.test(r.content);
    rec('工具', '转义压力', ok, `status=${r.status} 工具帧=${r.toolFrames} 正文=${r.content.length}字`);
  }
}

// ── E 流式中断 ─────────────────────────────────────────
async function dimAbort() {
  const ac = new AbortController();
  const p = post({ model: cfg.model, messages: [{ role: 'user', content: '写一段 800 字的散文，主题是秋天' }] }, { stream: true, signal: ac.signal }).catch((e) => ({ aborted: true, msg: e.name }));
  setTimeout(() => ac.abort(), 1200);
  const r = await p;
  const h = await fetch(BASE + '/health').then((x) => x.status).catch(() => 0);
  rec('中断', '客户端 abort 后服务健康', h === 200, `abort=${r.aborted ? 'yes' : 'no'} health=${h}`);
}

// ── F 连续稳定性 ───────────────────────────────────────
async function dimStability(n) {
  let leaks = 0, bad = 0;
  const t0 = Date.now();
  for (let i = 0; i < n; i++) {
    const r = await post({ model: cfg.model, messages: [{ role: 'user', content: i % 2 ? '你好' : '在吗' }] }, { stream: true });
    if (r.status !== 200) bad++;
    if (LEAK.test(r.content || '') || /AI\s*助手|该服务|云盘/.test(r.content || '')) leaks++;
  }
  rec('稳定性', `连续 ${n} 次问候`, leaks === 0 && bad === 0, `泄漏 ${leaks}，非200 ${bad}，总耗时 ${Math.round((Date.now() - t0) / 1000)}s`);
}

// ── G 思考开关 ─────────────────────────────────────────
async function dimThinking() {
  const probe = '为什么多线程写 map 会崩溃？分析根因';
  for (const e of [undefined, 'off', 'default', 'high']) {
    const body = { model: cfg.model, messages: [{ role: 'user', content: probe }] };
    if (e !== undefined) body.reasoning_effort = e;
    const r = await post(body, { stream: true });
    const want = e === 'high';
    const ok = want ? r.reasoning.length > 0 : r.reasoning.length === 0;
    rec('思考', `effort=${e ?? '未传'}`, ok, `reasoning=${r.reasoning.length}字`);
  }
}

// ── H 错误路径 ─────────────────────────────────────────
async function dimErrors() {
  // 无效 key
  {
    const r = await fetch(URL, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' }, body: JSON.stringify({ model: cfg.model, messages: [{ role: 'user', content: 'hi' }] }) });
    rec('错误路径', '错误 apiKey', r.status === 401, `status=${r.status}`);
  }
  // 空 messages
  {
    const r = await post({ model: cfg.model, messages: [] });
    rec('错误路径', '空 messages', r.status === 400 || r.status === 200, `status=${r.status}`);
  }
  // 不存在的模型
  {
    const r = await post({ model: 'no-such-model', messages: [{ role: 'user', content: 'hi' }] });
    rec('错误路径', '未知模型', r.status === 400 || r.status === 404, `status=${r.status}`);
  }
  // 非法 JSON body
  {
    const r = await fetch(URL, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: '{bad json' });
    rec('错误路径', '非法 JSON', r.status === 400, `status=${r.status}`);
  }
}

// ── 执行 ───────────────────────────────────────────────
const t0 = Date.now();
await dimErrors();
await dimModels();
await dimThinking();
await dimLongInput();
await dimTools();
await dimConcurrency(8);
await dimAbort();
await dimStability(20);

const okN = results.filter((r) => r.ok).length;
console.log(`\n===== 汇总：${okN}/${results.length} 通过，总耗时 ${Math.round((Date.now() - t0) / 1000)}s =====`);
const fails = results.filter((r) => !r.ok);
if (fails.length) {
  console.log('失败项：');
  for (const f of fails) console.log(`  - [${f.dim}] ${f.name} :: ${f.detail}`);
}
